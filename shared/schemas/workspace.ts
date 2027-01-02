import { layoutDiagnosis } from "../workspace-layout.js"
import { layoutContainerSchema } from "./workspace-blocks/layout.js"
import { publicRule } from "./protocol-fields.js"
import { actionOperations } from "../action-operations.js"
import { workspaceLimits } from "../workspace-limits.js"
import { subviewIssue, subviewOf } from "../workspace-subviews.js"
import { apiActionReferenceSchema, apiActionBindingSchema } from "./api-action.js"
import { bindingIssue, validateRecordFields } from "./workspace-blocks/validate-record.js"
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
import { hasRowIdentity, querySchema, type WorkspaceRuntimeParams } from "./workspace-query.js"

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
    hasRowIdentity,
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

export const WORKSPACE_DOCUMENT_VERSION = 3

export const bindingKindSchema = z.enum(["unknown_query", "duplicate_query", "unused_query", "output_field", "chart_fields"])
export type BindingKind = z.infer<typeof bindingKindSchema>

// A public location is positional. Never use node identifiers, titles or tab
// names as diagnostic values, even for an otherwise visible document.
const componentIndex = z.int().nonnegative().lt(workspaceLimits.components)
export const layoutConstraintSchema = z.strictObject({
    kind: z.enum(["duplicate", "duplicate_component", "unknown", "non_independent", "missing", "id_conflict", "empty", "filter_anchor",
        "root_tab", "tab_group", "tab_order"]),
    componentIndex: componentIndex.optional(),
    relatedPath: z.array(z.enum(["layout", "children", "components", "id", "componentId", "tab", "filtersBeforeId"])
        .or(z.int().nonnegative())).optional(),
    missingComponentIndices: z.array(componentIndex).max(workspaceLimits.components).optional(),
})
export type LayoutConstraint = z.infer<typeof layoutConstraintSchema>

const documentShape = {
    layout: layoutContainerSchema.optional(),
    title: z.string().trim().min(1).max(120),
    description: z.string().max(1000).default(""),
}

function buildDocument<T extends typeof interactiveTable | typeof proposalTable, S extends z.ZodRawShape>(
    display: z.ZodType<CountDisplayConfig>, table: T, extra: S,
) {
    const component = makeWorkspaceBlockSchema(display, table, extra)
    return z.strictObject({ ...documentShape, version: z.literal(WORKSPACE_DOCUMENT_VERSION), queries: z.array(querySchema).max(workspaceLimits.queries),
        components: z.array(component).max(workspaceLimits.components) })
}

export const workspaceProposalSchema = buildDocument(installedCountDisplaySchema, proposalTable, {}).extend({
    apiActions: z.array(apiActionReferenceSchema).min(1).max(12).optional(),
    actions: z.array(actionReferenceSchema).max(workspaceLimits.actions).optional(),
})

export function makeInteractiveDocument(display: z.ZodType<CountDisplayConfig>) {
    return buildDocument(display, interactiveTable.extend(transformShape), transformShape).extend({
        actions: z.array(actionBindingSchema).max(workspaceLimits.actions).optional(),
        sqlActions: z.array(savedStatementSchema).min(1).max(12).optional(),
        apiActions: z.array(apiActionBindingSchema).min(1).max(12).optional(),
    })
}

export const interactiveDocument = makeInteractiveDocument(installedCountDisplaySchema)

type ActionScope = Pick<z.infer<typeof interactiveDocument>, "queries" | "components" | "actions">
// Private tables inherit the owner's controls and time predicates.
export function inheritedConditions(document: WorkspaceDocument, targetId: string,
    values?: WorkspaceRuntimeParams["controls"], link?: WorkspaceRuntimeParams["link"]) {
    const target = document.components.find(item => item.id === targetId)
    const view = subviewOf(target)
    if (!view) return 0
    const owner = document.components.find(item => item.id === view.ownerId)
    if (owner?.type !== "chart" && owner?.type !== "metric" && owner?.type !== "count") return 0
    const query = document.queries.find(item => item.id === owner.queryId)
    if (!query) return 0
    const range = owner.period || owner.type === "chart" && (link?.chart ?? owner.time)?.range
    const extra = owner.type === "chart" ? (query.timeAxis ? 2 : 1) : owner.type === "count" ? owner.filters?.length ?? 0 : 0
    return reservedConditions(query.filters.length + extra + (range ? 2 : 0), owner.pageFilters, link?.controls ?? values)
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
        const operation = actionOperations[action.operation]
        if (actionIds.has(action.id) || triggers.has(target) || !query || query.api ||
            (operation.event === "rowSubmit" && !hasRowIdentity(query)) ||
            ("keyField" in action && !query.fields.includes(action.keyField)) ||
            (!operation.supportsPeriod && table?.type === "table" && table.period)) {
            context.addIssue({ code: "custom", path: ["actions", index], ...publicRule("操作须绑定独立的普通表格，行操作需要明确主键。每张表只能绑定一次同类操作。") })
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
            base.identity !== keyField || !base.fields.includes(keyField)) {
            context.addIssue({ code: "custom", path: [...path, "rowsFrom"], ...publicRule("关联列表需要同源的两张普通原表、父表主键和独立的子查询。聚合名单不能直接下钻。") })
        }
    }
    if (component.type === "table") validateTableControls(component, path, context)
    if (component.type === "detail" && component.rowFrom) {
        const { componentId, keyField } = component.rowFrom
        const table = components.get(componentId)
        const tableQuery = table?.type === "table" ? queries.get(table.queryId) : undefined
        if (
            !tableQuery || tableQuery.identity !== keyField || query.identity !== keyField || (table?.type === "table" && table.rowsFrom) ||
            tableQuery.datasourceId !== query.datasourceId ||
            tableQuery.table !== query.table ||
            !tableQuery.fields.includes(keyField) ||
            linkedTables.has(componentId)
        ) {
            context.addIssue({ code: "custom", path: [...path, "rowFrom"], ...publicRule("Invalid or duplicate row detail binding", "行详情需绑定同表主键，且每个表格只能绑定一次。") })
        }
        linkedTables.add(componentId)
    }
}

// Independent of query compilation. On an invalid SQL proposal we can still
// point at conflicting indices, without resolving or disclosing any binding.
export function componentIdConflicts(components: readonly unknown[]) {
    const first = new Map<string, number>()
    const conflicts = []
    for (const [index, item] of components.entries()) {
        if (!item || typeof item !== "object" || !("id" in item) || typeof item.id !== "string" || !item.id.trim()) continue
        const id = item.id.trim()
        const prior = first.get(id)
        if (prior === undefined) first.set(id, index)
        else conflicts.push({
            path: ["components", index, "id"],
            reason: "组件 id 与 relatedPath 处重复。核对布局和组件关联中的引用，不能按顺序猜测归属。",
            layout: { kind: "duplicate_component", componentIndex: index, relatedPath: ["components", prior, "id"] } satisfies LayoutConstraint,
        })
    }
    return conflicts
}

export function validateReferences(document: z.infer<typeof interactiveDocument>, context: z.RefinementCtx) {
    for (const [index, query] of document.queries.entries()) {
        if (query.filters.length || query.orderBy || query.offset) {
            context.addIssue({ code: "custom", path: ["queries", index], ...publicRule("固定筛选、排序和偏移量请写入 SQL。工作台文档不能保存临时运行参数。") })
        }
    }
    const httpActions = document.apiActions ?? []
    if (!httpActions.length && (!document.queries.length || !document.components.length)) {
        context.addIssue({ code: "custom", path: ["components"], ...publicRule("工作台需要数据组件或接口操作。") })
    }
    if (new Set(httpActions.map(a => a.id)).size !== httpActions.length ||
        new Set(httpActions.map(a => a.datasourceId + "/" + a.operationId)).size !== httpActions.length) {
        context.addIssue({ code: "custom", path: ["apiActions"], ...publicRule("同一操作或标识不能重复添加。") })
    }
    const queries = new Map<string, ActionScope["queries"][number]>()
    for (const [index, query] of document.queries.entries()) {
        if (queries.has(query.id)) context.addIssue(bindingIssue(["queries", index, "id"], "duplicate_query", "查询 id 必须唯一。"))
        queries.set(query.id, query)
    }
    const components = new Map(document.components.map((component) => [component.id, component]))
    if (components.size !== document.components.length) {
        for (const { path, reason, layout } of componentIdConflicts(document.components))
            context.addIssue({ code: "custom", path, message: "Duplicate component IDs", params: { publicReason: reason, layout } })
    }

    const references = { document, queries, components, linkedTables: new Set<string>() }
    validateActionReferences(references, context)

    const transformIds = new Set<string>()
    const pageFilters = new Map<string, string>()
    const issue = layoutDiagnosis(document)
    if (issue) context.addIssue({ code: "custom", path: issue.path, message: issue.message,
        params: { publicReason: issue.message, layout: issue.layout } })
    for (const [index, component] of document.components.entries()) {
        if (component.type === "placeholder") continue
        if (component.subview) {
            const message = subviewIssue(document, component.id)
            if (message) context.addIssue({ code: "custom", path: ["components", index, "subview"], message })
        }
        const path = ["components", index]
        const query = queries.get(component.queryId)
        if (!query) {
            context.addIssue(bindingIssue([...path, "queryId"], "unknown_query", "组件的 queryId 必须引用本次可用的查询。"))
            continue
        }
        if (query.api && invalidApiBlock(component)) {
            context.addIssue({ code: "custom", path, ...publicRule("接口快照不支持数据库表单或主键关联。") })
        }
        if (component.period && (component.subview ||
            component.type === "detail" && component.rowFrom ||
            component.type === "table" && (component.form?.standalone || component.form?.operations.some(op => op !== "insert")) ||
            component.type === "chart" && query.timeAxis?.as === component.xField)) {
            context.addIssue({ code: "custom", path: [...path, "period"], ...publicRule("时段须绑定独立组件的源表日期字段，时间轴使用 time.range，明细沿用入口时段。") })
        }
        if (component.type === "detail" || component.type === "table") validateRecordFields(document, component, query, path, context)
        if (component.type === "chart" || component.type === "metric") validateStatistic(component, query, path, context)
        validatePageFilters(component, path, context, pageFilters)
        validateTransforms(component, query, path, context, transformIds)
        if (component.type === "table") {
            validateTableDisplay(component, query, path, context, inheritedConditions(document, component.id))
        }
        validateRowBindings(component, query, path, context, references)
    }
    // A broken reference can itself explain why a query appears unused.
    // Report it before the downstream consequences in bounded diagnostics.
    validateDocumentBindings(document, context)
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
        if (!referenced.has(query.id)) context.addIssue(bindingIssue(["queries", index], "unused_query", "每个查询都需要绑定到工作台组件。"))
    }
}

export type WorkspaceDocument = z.infer<typeof workspaceDocumentSchema>
