import { chartTypeIssue } from "./workspace-blocks/chart.js"
import { supportsColumnFormat, supportsValueFormat } from "./workspace-blocks/value-format.js"
import { statisticFields } from "./workspace-blocks/statistic-labels.js"
import { reservedConditions, validateViewReferences } from "./workspace-blocks/table-views.js"
import { z } from "zod"
import { transformAllowed, transformLimits, transformShape } from "./browser-transform.js"
import { compatibleScale, validateFormatReferences } from "./workspace-blocks/table-format.js"
import { actionBindingSchema, actionReferenceSchema } from "./action-binding.js"
import { supportsWorkspaceControl } from "../workspace-controls.js"
import type { CountDisplayConfig } from "../count-displays/definition.js"
import { installedCountDisplaySchema } from "./count-display.js"
import { displayLimits, planSize } from "./workspace-blocks/display-plan.js"
import { interactiveTable, makeWorkspaceBlockSchema, proposalTable, workspaceComponentSchema } from "./workspace-blocks/index.js"
import { isPlainRowsQuery, querySchema, WORKSPACE_QUERY_FILTER_LIMIT } from "./workspace-query.js"

export {
    countSchema,
    rowsReferenceSchema,
    tableColumnsSchema,
    workspaceComponentSchema,
    type WorkspaceControl,
    type WorkspaceTableColumn,
} from "./workspace-blocks/index.js"
export {
    WORKSPACE_QUERY_FILTER_LIMIT,
    WORKSPACE_QUERY_OFFSET_LIMIT,
    WORKSPACE_QUERY_ROW_LIMIT,
    WORKSPACE_ROW_KEY_MAX_LENGTH,
    filterSchema,
    isPlainRowsQuery,
    isSelectableParentKey,
    isSelectableRowKey,
    queryOperation,
    querySchema,
    workspaceFilterOperators,
    workspaceRowKeySchema,
    workspaceRuntimeParamsSchema,
    type WorkspaceQuery,
    type WorkspaceRuntimeParams,
} from "./workspace-query.js"

export const documentQueries = (query: typeof querySchema) =>
    z.array(query).min(1).max(20).describe("组件使用的只读查询。每条新增查询应由至少一个数据组件引用。")

const documentShape = {
    title: z.string().trim().min(1).max(120),
    description: z.string().max(1000).default(""),
    queries: documentQueries(querySchema),
}

function buildDocument<T extends typeof interactiveTable | typeof proposalTable, S extends z.ZodRawShape>(
    display: z.ZodType<CountDisplayConfig>, table: T, extra: S,
) {
    const component = makeWorkspaceBlockSchema(display, table, extra)
    return z.strictObject({ ...documentShape, version: z.literal(2), components: z.array(component).min(1).max(40) })
}

export const workspaceProposalSchema = buildDocument(installedCountDisplaySchema, proposalTable, {}).extend({
    actions: z.array(actionReferenceSchema).max(20).optional(),
})

export function makeInteractiveDocument(display: z.ZodType<CountDisplayConfig>) {
    return buildDocument(display, interactiveTable.extend(transformShape), transformShape).extend({ actions: z.array(actionBindingSchema).max(20).optional() })
}

export const interactiveDocument = makeInteractiveDocument(installedCountDisplaySchema)

type LinkScope = Pick<z.infer<typeof interactiveDocument>, "queries" | "components" | "actions">
type LinkSource = Extract<LinkScope["components"][number], { type: "chart" }>

// A linked chart can only narrow independent views of the same physical dataset.
export function chartLinkTargets(document: LinkScope, source: LinkSource) {
    const base = document.queries.find((q) => q.id === source.queryId)
    if (!base || base.lookup || base.having?.length || base.groupBy?.length !== 1 || base.groupBy[0] !== source.xField ||
        source.transforms?.length || source.splitBy || document.components.some((c) => c.type === "chart" && c.links?.includes(source.id))) return []
    const excluded = new Set(document.actions?.map((a) => a.trigger.componentId))
    for (const c of document.components) {
        if (c.type === "table" && c.rowsFrom) excluded.add(c.rowsFrom.componentId)
        if (c.type === "detail" && c.rowFrom) excluded.add(c.rowFrom.componentId)
        if (c.type === "count" && c.filtersFrom) excluded.add(c.filtersFrom.tableId)
    }
    return document.components.filter((c) => {
        if ((c.type !== "chart" && c.type !== "table") || c.id === source.id || excluded.has(c.id) || c.transforms?.length) return false
        if (c.type === "chart" ? c.links?.length : c.rowsFrom) return false
        const q = document.queries.find((item) => item.id === c.queryId)
        return q && q.datasourceId === base.datasourceId && q.table === base.table && !q.lookup &&
            (c.type !== "table" || isPlainRowsQuery(q))
    })
}

export function validateReferences(document: Pick<z.infer<typeof interactiveDocument>, "queries" | "components" | "actions">, context: z.RefinementCtx) {
    const queries = new Map(document.queries.map((query) => [query.id, query]))
    const components = new Map(document.components.map((component) => [component.id, component]))
    if (queries.size !== document.queries.length) context.addIssue({ code: "custom", message: "Duplicate query IDs" })
    if (components.size !== document.components.length) context.addIssue({ code: "custom", message: "Duplicate component IDs" })

    const actionIds = new Set<string>()
    const triggers = new Set<string>()
    for (const [index, action] of (document.actions ?? []).entries()) {
        const table = components.get(action.trigger.componentId)
        const query = table?.type === "table" && !table.rowsFrom ? queries.get(table.queryId) : undefined
        const target = JSON.stringify([action.trigger.componentId, action.operation])
        if (actionIds.has(action.id) || triggers.has(target) || !query || !isPlainRowsQuery(query) ||
            ("keyField" in action && !query.fields.includes(action.keyField)) ||
            (action.operation === "support.note.update" && query.filters.some((filter) => filter.operator !== "eq" || filter.value === null || filter.value === ""))) {
            context.addIssue({ code: "custom", path: ["actions", index], message: "操作须绑定独立的普通表格，行操作需要明确主键。每张表只能绑定一次同类操作。" })
        }
        actionIds.add(action.id)
        triggers.add(target)
    }

    const transformIds = new Set<string>()
    let displayBytes = 0
    const linkedTables = new Set<string>()
    for (const [index, component] of document.components.entries()) {
        if (component.type === "placeholder") continue
        const path = ["components", index]
        const query = queries.get(component.queryId)
        if (!query) {
            context.addIssue({ code: "custom", path: [...path, "queryId"], message: `Unknown query: ${component.queryId}` })
            continue
        }
        if ("transforms" in component && component.transforms) {
            const targets = new Set<string>()
            for (const binding of component.transforms) {
                if (transformIds.has(binding.id) || transformIds.size >= transformLimits.sources || targets.has(binding.target)
                    || !transformAllowed(component, query, binding)) {
                    context.addIssue({ code: "custom", path: [...path, "transforms"], message: "脚本与当前组件字段或显示规则不匹配。" })
                    break
                }
                targets.add(binding.target)
                transformIds.add(binding.id)
            }
        }
        if (component.type === "chart") {
            if (component.links) {
                const targets = new Set(chartLinkTargets(document, component).map((c) => c.id))
                if (new Set(component.links).size !== component.links.length || component.links.some((id) => !targets.has(id))) {
                    context.addIssue({ code: "custom", path: [...path, "links"], message: "图表仅可按一个分组维度联动同库同表的独立图表或明细表，不能重复或串联。" })
                }
            }
            const stats = component.analysis
            const aggregate = query.aggregates?.find((item) => item.as === component.yField)
            if (stats && (component.transforms?.length ||
                ((stats.cumulative || stats.movingAverage) && query.timeBucket?.as !== component.xField) ||
                ((stats.cumulative || stats.share) && (!aggregate || !["sum", "count"].includes(aggregate.fn))))) {
                context.addIssue({ code: "custom", path: [...path, "analysis"], message: "仅普通求和或计数可累计、算占比。移动平均及累计需时间轴，分析不可与显示脚本混用。" })
            }
            const issue = chartTypeIssue(component)
            if (issue) context.addIssue({ code: "custom", path: [...path, "chartType"], message: issue })
            const { series = [], splitBy, xField, yField } = component
            const keys = [xField, yField, ...series.map((s) => s.field)]
            if (new Set(keys).size !== keys.length || series.some((s) => !query.fields.includes(s.field) ||
                s.format && !supportsValueFormat(query, s.field, s.format, true))) {
                context.addIssue({ code: "custom", path: [...path, "series"], message: "图表系列需要互不重复的查询输出和对应数值格式。" })
            }
            if (splitBy && (series.length || keys.includes(splitBy) || !query.fields.includes(splitBy) ||
                !query.groupBy?.includes(splitBy) || !(query.groupBy.includes(xField) || query.timeBucket?.as === xField))) {
                context.addIssue({ code: "custom", path: [...path, "splitBy"], message: "系列拆分需要另一个已输出的分组维度，且只支持一个数值指标。" })
            }
        }
        if (component.type === "chart" && component.time) {
            const { range, from, to, unit } = component.time
            const badRange = range === "custom" ? !from || !to || from > to : from !== undefined || to !== undefined
            if (badRange || (range !== "all" && query.filters.length > WORKSPACE_QUERY_FILTER_LIMIT - 2) || query.timeBucket?.as !== component.xField || (component.transforms?.length && unit && unit !== "day")) {
                context.addIssue({ code: "custom", path: [...path, "time"], message: "时间设置需要日期分组横轴和有效区间，已绑定脚本的图表只允许按日统计。" })
            }
        }
        if (component.type === "metric" || component.type === "chart") {
            const field = component.type === "metric" ? component.field : component.yField
            if (component.valueFormat && !supportsValueFormat(query, field, component.valueFormat, component.type === "chart")) {
                context.addIssue({ code: "custom", path: [...path, "valueFormat"], message: "显示格式与统计口径不匹配。" })
            }
            if (component.type === "chart" && component.xFormat && !supportsValueFormat(query, component.xField, component.xFormat)) {
                context.addIssue({ code: "custom", path: [...path, "xFormat"], message: "横轴格式与字段不匹配。" })
            }
        }
        if ((component.type === "metric" || component.type === "chart") && component.fieldLabels) {
            const allowed = statisticFields(component, query)
            if (component.fieldLabels.some(({ field }) => !allowed.has(field))) {
                context.addIssue({ code: "custom", path: [...path, "fieldLabels"], message: "统计显示名只能对应当前展示中的字段。" })
            }
        }
        if (component.type === "metric" && !query.fields.includes(component.field)) {
            context.addIssue({ code: "custom", path: [...path, "field"], message: `Metric field is not in its query: ${component.field}` })
        }
        if (component.type === "chart" && (component.xField === component.yField ||
            !query.fields.includes(component.xField) || !query.fields.includes(component.yField))) {
            context.addIssue({ code: "custom", path, message: "图表需要绑定查询输出中的两个不同字段。" })
        }
        if (component.type === "count" && component.filtersFrom) {
            const { tableId, controlIds } = component.filtersFrom
            const table = components.get(tableId)
            const declared = new Set(table?.type === "table" ? table.controls?.map(({ id }) => id) : [])
            if (table?.type !== "table" || table.queryId !== query.id ||
                new Set(controlIds).size !== controlIds.length || controlIds.some((id) => !declared.has(id))) {
                context.addIssue({ code: "custom", path: [...path, "filtersFrom"], message: "计数卡只能共享同一查询的表格已声明的筛选控件。" })
            }
        }
        if (component.type === "table" && component.columns?.some(({ field }) => !query.fields.includes(field))) {
            context.addIssue({ code: "custom", path: [...path, "columns"], message: "列展示只能绑定该表格已有的查询输出字段。" })
        }
        if (component.type === "table" && !validateViewReferences(component.views, query.fields, reservedConditions(query.filters.length, component.controls))) {
            context.addIssue({ code: "custom", path: [...path, "views"], message: "请检查视图中的列和筛选范围。" })
        }
        if (component.type === "table" && component.columns) {
            for (const column of component.columns) {
                if (!column.displayPlan) continue
                displayBytes += planSize(column.displayPlan)
                if (displayBytes > displayLimits.documentBytes) {
                    context.addIssue({ code: "custom", path, message: "工作台显示规则过多，请减少规则或缩短文字。" })
                    return
                }
            }
            if (component.columns.some((column) => !supportsColumnFormat(query, column))) {
                context.addIssue({ code: "custom", path: [...path, "columns"], message: "列显示格式与统计口径不匹配。" })
            }
            if (!component.columns.every(compatibleScale)) context.addIssue({ code: "custom", path, message: "列格式不支持所选单位。" })
            if (!validateFormatReferences(component.columns, query.fields)) {
                context.addIssue({ code: "custom", path: [...path, "columns"], message: "条件格式只能使用本表已输出的字段。" })
            }
            const hidden = new Set(component.columns.filter((column) => column.hidden).map((column) => column.field))
            if (query.fields.every((field) => hidden.has(field))) {
                context.addIssue({ code: "custom", path: [...path, "columns"], message: "请至少保留一个可见的查询列。" })
            }
        }
        if (component.type === "table" && component.rowsFrom) {
            const { componentId, keyField } = component.rowsFrom
            const parent = components.get(componentId)
            const base = parent?.type === "table" && !parent.rowsFrom ? queries.get(parent.queryId) : undefined
            const shared = document.components.some((other) => other !== component && other.type !== "placeholder" && other.queryId === query.id)
            if (!base || shared || base.datasourceId !== query.datasourceId || base.table === query.table ||
                !isPlainRowsQuery(base) || !isPlainRowsQuery(query) || !base.fields.includes(keyField)) {
                context.addIssue({ code: "custom", path: [...path, "rowsFrom"], message: "关联列表需要同源的两张普通原表、父表主键和独立的子查询。聚合名单不能直接下钻。" })
            }
        }
        if (component.type === "table" && component.controls) {
            const controls = component.controls
            if (new Set(controls.map((control) => control.id)).size !== controls.length) {
                context.addIssue({ code: "custom", path: [...path, "controls"], message: "Duplicate control IDs" })
            }
            for (const [controlIndex, { operator, valueType, defaultValue }] of controls.entries()) {
                if (defaultValue !== undefined && (operator !== "eq" || valueType !== "text")) {
                    context.addIssue({ code: "custom", path: [...path, "controls", controlIndex, "defaultValue"], message: "初始值仅适用于文本等值筛选。" })
                }
                if (!supportsWorkspaceControl(operator, valueType)) {
                    context.addIssue({
                        code: "custom",
                        path: [...path, "controls", controlIndex, "operator"],
                        message: "Operator is not supported for the control value type",
                    })
                }
            }
        }
        if (component.type === "detail" && component.rowFrom) {
            const { componentId, keyField } = component.rowFrom
            const table = components.get(componentId)
            const tableQuery = table?.type === "table" ? queries.get(table.queryId) : undefined
            if (
                !tableQuery || (table?.type === "table" && table.rowsFrom) ||
                tableQuery.datasourceId !== query.datasourceId ||
                tableQuery.table !== query.table ||
                !tableQuery.fields.includes(keyField) ||
                linkedTables.has(componentId)
            ) {
                context.addIssue({ code: "custom", path: [...path, "rowFrom"], message: "Invalid or duplicate row detail binding" })
            }
            linkedTables.add(componentId)
        }
    }
}

export const workspaceV1DocumentSchema = z
    .strictObject({ ...documentShape, version: z.literal(1), components: z.array(workspaceComponentSchema).min(1).max(40) })
    .superRefine(validateReferences)
    .superRefine(({ queries }, context) => {
        for (const [index, query] of queries.entries()) {
            if (query.operation) {
                context.addIssue({ code: "custom", path: ["queries", index, "operation"], message: "操作引用需要第二版工作台。" })
            }
            if (query.aggregates || query.groupBy || query.having || query.timeBucket) {
                context.addIssue({ code: "custom", path: ["queries", index], message: "分组和聚合查询需要第二版工作台。" })
            }
        }
    })
export const workspaceV2DocumentSchema = interactiveDocument.superRefine(validateReferences)
export const workspaceDocumentSchema = z.discriminatedUnion("version", [workspaceV1DocumentSchema, workspaceV2DocumentSchema])
    .superRefine((document, context) => {
        const referenced = new Set(document.components.flatMap((component) => component.type === "placeholder" ? [] : [component.queryId]))
        for (const [index, query] of document.queries.entries()) {
            if (!referenced.has(query.id)) context.addIssue({ code: "custom", path: ["queries", index], message: "每个查询都需要绑定到工作台组件。" })
        }
    })

export type WorkspaceDocument = z.infer<typeof workspaceDocumentSchema>
