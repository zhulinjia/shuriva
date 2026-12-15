import { validateComputedReferences } from "./workspace-blocks/computed.js"
import { reservedConditions, validateViewReferences } from "./workspace-blocks/table-views.js"
import { z } from "zod"
import { compatibleScale, validateFormatReferences } from "./workspace-blocks/table-format.js"
import { actionBindingSchema, actionReferenceSchema } from "./action-binding.js"
import { supportsWorkspaceControl } from "../workspace-controls.js"
import type { CountDisplayConfig } from "../count-displays/definition.js"
import { installedCountDisplaySchema } from "./count-display.js"
import { interactiveTable, makeWorkspaceBlockSchema, proposalTable, workspaceComponentSchema } from "./workspace-blocks/index.js"
import { isPlainRowsQuery, querySchema } from "./workspace-query.js"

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

function buildDocument<T extends typeof interactiveTable | typeof proposalTable>(display: z.ZodType<CountDisplayConfig>, table: T) {
    const component = makeWorkspaceBlockSchema(display, table)
    return z.strictObject({ ...documentShape, version: z.literal(2), components: z.array(component).min(1).max(40) })
}

export const workspaceProposalSchema = buildDocument(installedCountDisplaySchema, proposalTable).extend({
    actions: z.array(actionReferenceSchema).max(20).optional(),
})

export function makeInteractiveDocument(display: z.ZodType<CountDisplayConfig>) {
    return buildDocument(display, interactiveTable).extend({ actions: z.array(actionBindingSchema).max(20).optional() })
}

export const interactiveDocument = makeInteractiveDocument(installedCountDisplaySchema)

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

    const linkedTables = new Set<string>()
    for (const [index, component] of document.components.entries()) {
        if (component.type === "placeholder") continue
        const path = ["components", index]
        const query = queries.get(component.queryId)
        if (!query) {
            context.addIssue({ code: "custom", path: [...path, "queryId"], message: `Unknown query: ${component.queryId}` })
            continue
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
        if (component.type === "table" && !validateComputedReferences(component.computed, query.fields, Boolean(query.lookup))) {
            context.addIssue({ code: "custom", path: [...path, "computed"], message: "计算列必须使用不重名的标识和本表的查询字段。" })
        }
        if (component.type === "table" && component.columns?.some(({ field }) =>
            !query.fields.includes(field) && !component.computed?.some((column) => field === column.field))) {
            context.addIssue({ code: "custom", path: [...path, "columns"], message: "列展示只能绑定该表格已有的查询输出字段。" })
        }
        if (component.type === "table" && !validateViewReferences(component.views, query.fields, reservedConditions(query.filters.length, component.controls))) {
            context.addIssue({ code: "custom", path: [...path, "views"], message: "请检查视图中的列和筛选范围。" })
        }
        if (component.type === "table" && component.columns) {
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
