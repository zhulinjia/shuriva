import { subviewIssue, subviewOf } from "../workspace-subviews.js"
import { apiActionReferenceSchema, apiActionBindingSchema } from "./api-action.js"
import { validateRecordFields } from "./workspace-blocks/validate-record.js"
import { validatePageFilters, validateTransforms } from "./workspace-blocks/validate-page-bindings.js"
import { invalidApiBlock } from "./workspace-blocks/api-features.js"
import { validateStatistic } from "./workspace-blocks/validate-statistic.js"
import { validateTableControls, validateTableDisplay } from "./workspace-blocks/validate-table.js"
import { savedStatementSchema } from "./database.js"
import { reservedConditions } from "./workspace-blocks/table-views.js"
import { z } from "zod"
import { transformShape } from "./browser-transform.js"
import { actionBindingSchema, actionReferenceSchema } from "./action-binding.js"
import type { CountDisplayConfig } from "../count-displays/definition.js"
import { installedCountDisplaySchema } from "./count-display.js"
import { interactiveTable, makeWorkspaceBlockSchema, proposalTable } from "./workspace-blocks/index.js"
import { isPlainRowsQuery, querySchema } from "./workspace-query.js"

export {
    countSchema,
    rowsReferenceSchema,
    tableColumnsSchema,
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

export const WORKSPACE_DOCUMENT_VERSION = 2

const documentShape = {
    title: z.string().trim().min(1).max(120),
    description: z.string().max(1000).default(""),
}

function buildDocument<T extends typeof interactiveTable | typeof proposalTable, S extends z.ZodRawShape>(
    display: z.ZodType<CountDisplayConfig>, table: T, extra: S,
) {
    const component = makeWorkspaceBlockSchema(display, table, extra)
    return z.strictObject({ ...documentShape, version: z.literal(WORKSPACE_DOCUMENT_VERSION), queries: z.array(querySchema).max(20),
        components: z.array(component).max(40) })
}

export const workspaceProposalSchema = buildDocument(installedCountDisplaySchema, proposalTable, {}).extend({
    apiActions: z.array(apiActionReferenceSchema).min(1).max(12).optional(),
    actions: z.array(actionReferenceSchema).max(20).optional(),
})

export function makeInteractiveDocument(display: z.ZodType<CountDisplayConfig>) {
    return buildDocument(display, interactiveTable.extend(transformShape), transformShape).extend({
        actions: z.array(actionBindingSchema).max(20).optional(),
        sqlActions: z.array(savedStatementSchema).min(1).max(12).optional(),
        apiActions: z.array(apiActionBindingSchema).min(1).max(12).optional(),
    })
}

export const interactiveDocument = makeInteractiveDocument(installedCountDisplaySchema)

type ActionScope = Pick<z.infer<typeof interactiveDocument>, "queries" | "components" | "actions">
// A point detail intersects its query with the owner’s active filters and the selected group.
export function chartLinkBudget(document: WorkspaceDocument, targetId: string) {
    const target = document.components.find(item => item.id === targetId)
    const view = subviewOf(target)
    if (view?.event !== "point") return 0
    const owner = document.components.find(item => item.id === view.ownerId)
    if (owner?.type !== "chart") return 0
    const query = document.queries.find(item => item.id === owner.queryId)
    return query ? reservedConditions(query.filters.length + (query.timeBucket ? 2 : 1) + (owner.period || owner.time?.range ? 2 : 0), owner.pageFilters) : 0
}

type ReferenceIndex = {
    document: ActionScope
    queries: ReadonlyMap<string, ActionScope["queries"][number]>
    components: ReadonlyMap<string, ActionScope["components"][number]>
    linkedTables: Set<string>
}

function validateActionReferences({ document, queries, components }: ReferenceIndex, context: z.RefinementCtx) {
    const actionIds = new Set<string>()
    const triggers = new Set<string>()
    for (const [index, action] of (document.actions ?? []).entries()) {
        const table = components.get(action.trigger.componentId)
        const query = table?.type === "table" && !table.rowsFrom ? queries.get(table.queryId) : undefined
        const target = JSON.stringify([action.trigger.componentId, action.operation])
        if (actionIds.has(action.id) || triggers.has(target) || !query || !isPlainRowsQuery(query) ||
            ("keyField" in action && !query.fields.includes(action.keyField)) ||
            (action.operation === "support.note.update" && (table?.type === "table" && table.period || query.filters.some((filter) => filter.operator !== "eq" || filter.value === null || filter.value === "")))) {
            context.addIssue({ code: "custom", path: ["actions", index], message: "操作须绑定独立的普通表格，行操作需要明确主键。每张表只能绑定一次同类操作。" })
        }
        actionIds.add(action.id)
        triggers.add(target)
    }
}

function validateRowBindings(component: ActionScope["components"][number], query: ActionScope["queries"][number],
    path: (number | string)[], context: z.RefinementCtx, { document, queries, components, linkedTables }: ReferenceIndex) {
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
    if (component.type === "table") validateTableControls(component, path, context)
    if (component.type === "detail" && component.rowFrom) {
        const { componentId, keyField } = component.rowFrom
        const table = components.get(componentId)
        const tableQuery = table?.type === "table" ? queries.get(table.queryId) : undefined
        if (
            !tableQuery || tableQuery.sql || query.sql || (table?.type === "table" && table.rowsFrom) ||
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

export function validateReferences(document: z.infer<typeof interactiveDocument>, context: z.RefinementCtx) {
    validateDocumentBindings(document, context)
    const httpActions = document.apiActions ?? []
    if (!httpActions.length && (!document.queries.length || !document.components.length)) {
        context.addIssue({ code: "custom", path: ["components"], message: "工作台需要数据组件或接口操作。" })
    }
    if (new Set(httpActions.map(a => a.id)).size !== httpActions.length ||
        new Set(httpActions.map(a => a.datasourceId + "/" + a.operationId)).size !== httpActions.length) {
        context.addIssue({ code: "custom", path: ["apiActions"], message: "同一操作或标识不能重复添加。" })
    }
    const queries = new Map(document.queries.map((query) => [query.id, query]))
    const components = new Map(document.components.map((component) => [component.id, component]))
    if (queries.size !== document.queries.length) context.addIssue({ code: "custom", message: "Duplicate query IDs" })
    if (components.size !== document.components.length) context.addIssue({ code: "custom", message: "Duplicate component IDs" })

    const references = { document, queries, components, linkedTables: new Set<string>() }
    validateActionReferences(references, context)

    const transformIds = new Set<string>()
    let displayBytes = 0
    const pageFilters = new Map<string, string>()
    const panels = new Map<string, string>()
    for (const [index, component] of document.components.entries()) {
        if (component.type === "placeholder") continue
        if (component.subview) {
            const message = subviewIssue(document, component.id)
            if (message) context.addIssue({ code: "custom", path: ["components", index, "subview"], message })
        }
        if (component.panel) {
            const { id, title, mode, text, tab } = component.panel
            const definition = JSON.stringify([title, mode, text, !!tab])
            if (component.type === "detail" && component.rowFrom || panels.has(id) && panels.get(id) !== definition) {
                context.addIssue({ code: "custom", path: ["components", index, "panel"], message: "关联详情不能单独布局。同组的标题、说明、模式及是否分标签页必须一致。" })
            }
            panels.set(id, definition)
        }
        const path = ["components", index]
        const query = queries.get(component.queryId)
        if (!query) {
            context.addIssue({ code: "custom", path: [...path, "queryId"], message: `Unknown query: ${component.queryId}` })
            continue
        }
        if (query.api && invalidApiBlock(component)) {
            context.addIssue({ code: "custom", path, message: "请直接展示接口返回的字段。筛选、排序与统计能力由该接口提供。" })
        }
        if (component.period && (query.sql || query.api || component.subview ||
            component.type === "detail" && component.rowFrom ||
            component.type === "table" && (component.form?.standalone || component.form?.operations.some(op => op !== "insert")) ||
            component.type === "chart" && query.timeBucket?.as === component.xField ||
            query.lookup?.fields.some(f => f.as === component.period?.field))) {
            context.addIssue({ code: "custom", path: [...path, "period"], message: "时段须绑定独立组件的源表日期字段，时间轴使用 time.range，明细沿用入口时段。" })
        }
        if (component.type === "detail" || component.type === "table") validateRecordFields(document, component, query, path, context)
        if (component.type === "chart" || component.type === "metric") validateStatistic(component, query, path, context)
        validatePageFilters(component, query, path, context, pageFilters)
        validateTransforms(component, query, path, context, transformIds)
        if (component.type === "table") {
            const size = validateTableDisplay(component, query, path, context, chartLinkBudget(document, component.id), displayBytes)
            if (size === undefined) return
            displayBytes = size
        }
        validateRowBindings(component, query, path, context, references)
    }
}

export const workspaceDocumentSchema = interactiveDocument.superRefine(validateReferences)

function validateDocumentBindings(document: z.infer<typeof interactiveDocument>, context: z.RefinementCtx) {
    if (document.sqlActions) {
        const ids = new Set(document.sqlActions.map(action => action.id))
        if (ids.size !== document.sqlActions.length || document.sqlActions.some(action =>
            !document.queries.some(query => !query.api && query.datasourceId === action.datasourceId))) {
            context.addIssue({ code: "custom", path: ["sqlActions"], message: "操作需使用工作台已绑定的数据源，且标识不能重复。" })
        }
    }
    const referenced = new Set(document.components.flatMap((component) => component.type === "placeholder" ? [] : [component.queryId]))
    for (const [index, query] of document.queries.entries()) {
        if (!referenced.has(query.id)) context.addIssue({ code: "custom", path: ["queries", index], message: "每个查询都需要绑定到工作台组件。" })
    }
}

export type WorkspaceDocument = z.infer<typeof workspaceDocumentSchema>
