import { subviewOf } from "../../shared/workspace-subviews.js"
import { hasAccessPolicy } from "../../shared/schemas/source-access.js"
import { workflowPageSupported } from "../../shared/schemas/workflow.js"
import { chartLinkOwner, linkedTransformLocks, isSelectableRowKey, querySchema, WORKSPACE_QUERY_FILTER_LIMIT } from "../../shared/schemas/workspace.js"
import { canUseOutput, tableCapabilities, validationAccess } from "../datasources/access-policy.js"
import type { WorkspaceControl, WorkspaceDocument, WorkspaceQuery, WorkspaceRuntimeParams } from "../../shared/schemas/workspace.js"
import { chartSupportsTransforms } from "../../shared/schemas/browser-transform.js"
import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import { changedActionBindings, unavailable } from "../actions/bindings.js"
import { ReadActionCatalog } from "../actions/read-catalog.js"
import { buildAiMetadata, completeKeyTables } from "../datasources/ai-metadata.js"
import type { ChartLinkConstraint, ParentConstraint, QueryExecutionOptions, QueryResultMode, RowIdentity } from "../datasources/contracts.js"
import { invalidParams, parseFilterValue } from "../datasources/filter-values.js"
import { getQueryRelations, validateChartQuery } from "../datasources/query.js"
import { applyTableOrder } from "../datasources/query-binding.js"
import { validateTableQuery } from "../datasources/table-query.js"
import { normalizeParentKey } from "../datasources/related-rows.js"
import type { BindingRevisions, DatasourceService } from "../datasources/service.js"
import { ServiceError } from "../errors.js"
import { planMutation } from "../datasources/sql/mutation.js"
import { assertReadEnabled, changedBindingQueries } from "./bindings.js"
import { assertStoredDisplayLimits } from "./display-write.js"
import { transformProjection } from "./transform-policy.js"
import type { TransformProjection } from "./transform-access.js"
import { getControlFilters } from "./filter-values.js"
import {
    getChartLinkBinding,
    getFixedRowFilters,
    getWorkspaceComponentBinding,
    validateQueryBinding,
    validateWorkspaceBindings,
    validateWorkspaceComponentBinding,
    type WorkspaceBindingSource,
} from "./runtime-validation.js"

export type WorkspaceSources = Pick<DatasourceService, "getPublic" | "describe" | "execute"> & Partial<Pick<DatasourceService, "isScopeCurrent" | "policy">>
export type ActionTarget = { identity: RowIdentity; purpose: "page" | "status" }
export type ComponentReadOptions = QueryExecutionOptions & {
    tableTotal?: boolean
    defaults?: (fields: ReturnType<typeof tableCapabilities>) => void
    capture?: (value: TransformProjection) => void
}
export type ComponentOrigin = ({ kind: "saved"; target?: ActionTarget }
    | { kind: "preview"; baseline?: WorkspaceDocument; snapshot?: boolean }) & { catalog: ReadActionCatalog }

async function readBindingSource(sources: WorkspaceSources, id: string, signal?: AbortSignal) {
    const source = sources.getPublic(id)
    if (!source || source.id !== id) throw new ServiceError("invalid_input", "工作台的数据源不存在。")
    const schema = await sources.describe(id, signal)
    return { engine: source.engine, prepared: { id, schema } }
}

type ReadSource = Awaited<ReturnType<typeof readBindingSource>>

function linkedChart(document: WorkspaceDocument, componentId: string) {
    if (document.version !== 2) return false
    const component = document.components.find(item => item.id === componentId)
    if (component?.type !== "chart") return false
    const owner = component.id
    return document.components.some(source =>
        subviewOf(source)?.ownerId === owner || source.type === "chart" && source.links?.length && (source.id === owner || source.links.includes(owner)))
}

function bindingMetadata(source: ReadSource, scoped: boolean, requireComplete = scoped): WorkspaceBindingSource {
    const { id, schema } = source.prepared
    const partial = schema.warnings.some((warning) => warning.code === "tables_truncated" || warning.code === "columns_truncated")
    if (requireComplete && partial) {
        throw new ServiceError("invalid_input", "数据源结构不完整，请在读取完整结构后重试。", "workspace_source_unavailable")
    }
    // A saved binding belongs to the administrator. New draft bindings must still be
    // available to the assistant at preview, on every page, and at save time.
    const restricted = scoped && (schema.preferences.aiScope.mode === "selected" ||
        schema.preferences.aiScope.excludedTables?.length || schema.preferences.aiScope.excluded?.length || hasAccessPolicy(schema.preferences.access))
        ? buildAiMetadata(schema, schema.preferences, source.engine, id)
        : undefined
    const tables = restricted?.tables ?? schema.tables
    const relations = restricted?.relations ?? getQueryRelations(schema.tables, schema.preferences.relations, source.engine, id)
    const reservedLookupNames = restricted && new Map(schema.tables.map((table) => [
        table.name, new Set(table.columns.map(({ name }) => name.toLowerCase())),
    ]))
    return {
        engine: source.engine,
        access: validationAccess(schema.preferences.access, schema.tables, source.engine),
        tables,
        primaryKeyTables: partial ? [] : restricted ? completeKeyTables(schema.tables, tables) : schema.tables,
        relations,
        warnings: schema.warnings.map(({ code }) => code),
        reservedLookupNames,
    }
}

// Editing an existing binding may read its sealed configuration, never business rows.
export async function validateTransformSource(sources: WorkspaceSources, document: WorkspaceDocument, componentId: string, target: string) {
    const item = document.components.find(c => c.id === componentId)
    if (item && subviewOf(document.components.find(c => c.id === chartLinkOwner(item)))) invalidParams("子视图不支持显示脚本。")
    if (linkedChart(document, componentId)) invalidParams("参与联动的图表不能使用显示脚本。")
    const binding = getWorkspaceComponentBinding(document, componentId)
    const id = binding.query.datasourceId
    const source = await readBindingSource(sources, id)
    // Saved script access follows the same read and script projection as its saved component.
    // AI visibility still gates draft queries. Never validate source access against a partial schema.
    const { fileRevision, preferences } = source.prepared.schema
    validateWorkspaceComponentBinding(binding, new Map([[id, bindingMetadata(source, false, true)]]), "stored", projection => {
        if (!canUseOutput(preferences.access, binding.query, target, "script", projection)) {
            throw new ServiceError("forbidden", "当前字段不允许使用脚本。", "workspace_transform_denied")
        }
    })
    return { id, related: !!binding.parent, metadata: preferences.revision, snapshot: fileRevision }
}

export async function validateWorkspaceForSave(
    sources: WorkspaceSources,
    document: WorkspaceDocument,
    catalog: ReadActionCatalog,
    previous?: WorkspaceDocument,
    restoring = false,
    recheck?: ReadonlySet<string>,
): Promise<{ datasourceIds: string[]; revisions: BindingRevisions }> {
    if (document.version === 2) {
        for (const action of document.sqlActions ?? []) {
            if (sources.getPublic(action.datasourceId)?.engine === "file") invalidParams("文件快照不能绑定写入。")
            planMutation(action.sql)
        }
    }
    const datasourceIds = [...new Set(document.queries.map((query) => query.datasourceId))]
    if (!restoring && previous) {
        for (const item of document.components) {
            const prior = previous.components.find(c => c.id === item.id)
            const view = subviewOf(item)
            if (prior && subviewOf(prior)?.ownerId !== view?.ownerId) invalidParams("不能改变已有业务块的归属。")
            if (view && !prior && item.type !== "placeholder" && previous.queries.some(q => q.id === item.queryId)) {
                invalidParams("新增子视图必须使用独立的新查询。")
            }
        }
    }
    const changed = changedBindingQueries(document, previous)
    for (const queryId of recheck ?? []) changed.add(queryId)
    const actions = changedActionBindings(document, previous)
    for (const { query } of actions) changed.add(query.id)
    // A user-defined relation can keep its ID while its endpoints change between saves.
    const related = new Set<string>()
    if (document.version === 2) {
        for (const component of document.components) {
            if (component.type === "table" && component.rowsFrom) related.add(component.queryId)
            if (restoring && (("transforms" in component && component.transforms?.length)
                || (component.type === "table" && component.columns?.some((column) => column.displayPlan)))) {
                changed.add(component.queryId)
            }
        }
    }
    if (changed.size) assertReadEnabled(catalog, [...related].some((id) => changed.has(id)))
    const checked = new Set(document.queries.filter((query) => changed.has(query.id) || related.has(query.id))
        .map((query) => query.datasourceId))
    // Managed snapshots can be replaced independently of a workspace revision.
    for (const id of datasourceIds) if (sources.getPublic(id)?.engine === "file") checked.add(id)
    const metadata = new Map(await Promise.all([...checked].map(async (id) => [id, await readBindingSource(sources, id)] as const)))
    const previousQueries = previous && new Map(previous.queries.map((query) => [query.id, query]))
    // A targeted edit may share a source with a saved query outside the current AI scope.
    const retained = new Set(document.queries.filter((q) => checked.has(q.datasourceId) && !changed.has(q.id)).map((q) => q.id))
    for (const [selected, scoped] of [[changed, true], [retained, false]] as const) {
        if (!selected.size) continue
        const bindings = new Map<string, WorkspaceBindingSource>()
        for (const query of document.queries) {
            const id = query.datasourceId
            if (selected.has(query.id) && !bindings.has(id)) bindings.set(id, bindingMetadata(metadata.get(id)!, scoped))
        }
        validateWorkspaceBindings(document, bindings, previousQueries, selected, restoring ? "stored" : "write")
        if (scoped) for (const { query, action } of actions) {
            const source = bindings.get(query.datasourceId)
            if (!source || source.warnings?.length) unavailable()
            catalog.bind(action, query, source.tables, source.access)
            catalog.authorize(query, action, source.access)
        }
    }
    assertStoredDisplayLimits(document)
    const revisions = new Map([...metadata].map(([id, source]) => {
        const { fileRevision, preferences } = source.prepared.schema
        return [id, { snapshot: fileRevision, metadata: preferences.revision }]
    }))
    return { datasourceIds, revisions }
}

export async function previewRawQuery(
    sources: WorkspaceSources,
    query: WorkspaceQuery,
    options: QueryExecutionOptions,
    catalog: ReadActionCatalog,
) {
    assertReadEnabled(catalog)
    const source = await readBindingSource(sources, query.datasourceId, options.signal)
    validateQueryBinding(query, new Map([[query.datasourceId, bindingMetadata(source, true)]]))
    const rows = await sources.execute(query, "rows", { signal: options.signal, pageInfo: options.pageInfo, prepared: source.prepared })
    assertReadEnabled(catalog)
    return rows
}

function checkedQuery(query: WorkspaceQuery) {
    const parsed = querySchema.safeParse(query)
    if (!parsed.success) invalidParams("固定条件和运行条件超出查询限制，请减少条件后重试。")
    return parsed.data
}

function queryPlan(
    query: WorkspaceQuery,
    resultMode: QueryResultMode,
    options: NonNullable<Parameters<WorkspaceSources["execute"]>[2]>,
) {
    return { query: checkedQuery(query), resultMode, options }
}

function controlFilters(
    declared: WorkspaceControl[] | undefined,
    values: WorkspaceRuntimeParams["controls"],
    engine: DatasourceEngine,
) {
    const controls = new Map(declared?.map((control) => [control.id, control]))
    return Object.entries(values ?? {}).flatMap(([id, value]) => {
        const control = controls.get(id)
        if (!control) invalidParams("请求包含未绑定的筛选条件。")
        return getControlFilters(control, value, engine)
    })
}

export async function prepareComponentQuery(
    sources: WorkspaceSources,
    document: WorkspaceDocument,
    componentId: string,
    params: WorkspaceRuntimeParams,
    options: ComponentReadOptions,
    origin: ComponentOrigin,
) {
    const binding = getWorkspaceComponentBinding(document, componentId)
    const { component, query, row, parent } = binding
    assertReadEnabled(origin.catalog, Boolean(parent))
    if (options.tableTotal && (component.type !== "table" || (origin.kind === "saved" && origin.target))) {
        invalidParams("只有表格组件可查询分页总数。")
    }
    if (parent && !params.parent) invalidParams("请先选择父表记录。")
    if (!parent && params.parent) invalidParams("该组件未绑定父表。")
    if (!row && params.rowKey !== undefined) invalidParams("该组件未绑定行主键。")
    if (parent && params.link) invalidParams("关联列表只能通过父表接收图表联动。")
    const selection = params.parent?.link ?? params.link
    const view = subviewOf(document.components.find(item => item.id === chartLinkOwner(component)))
    if (view?.event === "point" && selection?.componentId !== view.ownerId) invalidParams("请在所属图表中选择数据点。")
    if (view && origin.kind === "saved" && origin.target) invalidParams("子视图只允许读取数据。")
    if (selection && (origin.kind === "preview" ? origin.snapshot : origin.target)) {
        invalidParams("历史预览和记录操作不支持图表联动。")
    }
    const linked = selection && getChartLinkBinding(document, selection.componentId, chartLinkOwner(component))
    let link: ChartLinkConstraint | undefined
    const requestedControls = Object.keys(params.controls ?? {}).length
    if (params.table !== undefined) {
        if (document.version !== 2 || component.type !== "table" || (origin.kind === "saved" && origin.target && !workflowPageSupported(params.table))) {
            invalidParams("该操作不接受表格查询选项。")
        }
        validateTableQuery(params.table, query)
        if (params.table.sorts && params.orderBy) invalidParams("只能指定一种排序方式。")
    }
    if (params.chart !== undefined) {
        if (document.version !== 2 || component.type !== "chart" || component.xField !== query.timeBucket?.as ||
            (origin.kind === "saved" && origin.target)) {
            invalidParams("时间查询只能用于已绑定日期分组横轴的图表。")
        }
        validateChartQuery(params.chart, query)
    }
    // The script fingerprint includes the original grouping. A different grain cannot reuse or issue a grant for it.
    const regrouped = component.type === "chart" && [params.chart?.unit, component.time?.unit]
        .some((unit) => unit !== undefined && unit !== query.timeBucket?.unit)
    if (regrouped && component.transforms?.length) invalidParams("请先移除图表脚本，再更改时间粒度。")
    if (params.search && (document.version !== 1 || component.type !== "table" || !query.fields.includes(params.search.field)))
        invalidParams("旧版表格只能搜索已显示字段。")
    const requiresSchema = origin.kind === "preview" || document.version === 2 || requestedControls ||
        (component.type === "table" && hasAccessPolicy(sources.policy?.(query.datasourceId)))
    const source = requiresSchema ? await readBindingSource(sources, query.datasourceId, options.signal) : undefined
    const prepared = source?.prepared
    let keyType
    if (source) {
        const display = component.type === "table" && "columns" in component && component.columns?.some((column) => column.displayPlan)
        const transforms = "transforms" in component && component.transforms?.length
        const scoped = origin.kind === "preview" && ((origin.snapshot && (display || !!transforms))
            || changedBindingQueries(document, origin.baseline).has(query.id))
        const metadata = new Map([[query.datasourceId, bindingMetadata(source, scoped)]])
        if (origin.kind === "preview") {
            // Card conditions are validated separately with their own error code.
            const base = document.queries.find((item) => item.id === query.id)!
            const previous = (id: string) => origin.baseline?.queries.find((item) => item.id === id)
            validateQueryBinding(base, metadata, previous(base.id))
            if (row && row.tableQuery.id !== base.id) validateQueryBinding(row.tableQuery, metadata, previous(row.tableQuery.id))
            if (parent) validateQueryBinding(parent.query, metadata, previous(parent.query.id))
            if (linked) validateQueryBinding(linked.query, metadata, previous(linked.query.id))
        }
        if (view?.event === "inspect") {
            const owner = getWorkspaceComponentBinding(document, view.ownerId)
            validateWorkspaceComponentBinding(owner, metadata, origin.kind === "saved" ? "stored" : "draft")
        }
        if (linked && selection) {
            validateWorkspaceComponentBinding(linked, metadata, origin.kind === "saved" ? "stored" : "draft")
            // Resolve controls against the source chart. Target and parent controls have separate namespaces.
            const { controls, ...params } = selection
            const filters = [...linked.query.filters, ...controlFilters(linked.controls, controls, source.engine)]
            link = { query: checkedQuery({ ...linked.query, filters }), params }
            if (params.chart) validateChartQuery(params.chart, link.query)
        }
        const target = options.capture && !view && !regrouped && !linkedChart(document, componentId) &&
            document.version === 2 && document.components.find((item) => item.id === componentId &&
                (item.type !== "chart" || chartSupportsTransforms(item)))
        keyType = validateWorkspaceComponentBinding(binding, metadata, origin.kind === "saved" || origin.snapshot ? "stored" : "draft",
            (projection) => {
                const access = source.prepared.schema.preferences.access
                if (component.type === "table" && hasAccessPolicy(access))
                    options.defaults?.(tableCapabilities(access, query, projection))
                if (!target || target.type === "count" || target.type === "placeholder" || options.tableTotal) return
                options.capture?.({
                    projection: transformProjection(target, query, source.engine, projection,
                        field => canUseOutput(source.prepared.schema.preferences.access, query, field, "script", projection),
                        document.version === 2 ? linkedTransformLocks(document, target) : undefined),
                    metadata: source.prepared.schema.preferences.revision, snapshot: source.prepared.schema.fileRevision,
                    related: !!parent, document, params,
                })
            })
    }
    if (row) {
        if (!isSelectableRowKey(params.rowKey) || requestedControls || params.orderBy || params.offset !== undefined) {
            invalidParams("行详情需要可准确识别所选记录的主键。")
        }
        if (!keyType || !source) throw new ServiceError("invalid_input", "行主键不可用。", "workspace_invalid_row_binding")
        const key = keyType === "text" && typeof params.rowKey === "string" ? params.rowKey : parseFilterValue(params.rowKey, keyType, source.engine)
        return queryPlan({
            ...query,
            filters: getFixedRowFilters(query, row),
            limit: 1,
            offset: 0,
        }, "rows", { signal: options.signal, prepared: source.prepared, link, rowIdentity: { field: row.keyField, value: key } })
    }

    if (component.type !== "table" && component.type !== "count") {
        if (params.orderBy || params.offset !== undefined) invalidParams("该组件没有排序或分页参数。")
        if (requestedControls && !source) invalidParams("该组件没有筛选参数。")
        const filtered = requestedControls && source ? {
            ...query, filters: [...query.filters, ...controlFilters(binding.controls, params.controls, source.engine)],
        } : query
        if (component.type === "chart") {
            return queryPlan(filtered, "rows", { signal: options.signal, pageInfo: options.pageInfo, prepared, chart: params.chart, link })
        }
        return queryPlan(filtered, "rows", { signal: options.signal, prepared, link })
    }
    if (component.type === "count" && (params.offset !== undefined || params.orderBy)) invalidParams("统计指标只接受绑定的筛选条件。")
    if (params.orderBy && !query.fields.includes(params.orderBy.field)) invalidParams("只能按当前表格的显示字段排序。")
    const filters = [...query.filters]
    if (params.search) filters.push({ ...params.search, operator: "contains" })
    if (requestedControls && source) filters.push(...controlFilters(binding.controls, params.controls, source.engine))
    if (component.type === "count") return queryPlan({ ...query, filters }, "count", { signal: options.signal, prepared, link })
    if (origin.kind === "saved" && origin.target) {
        // Leave space for the primary key check even when controls add runtime predicates.
        if (parent || filters.length >= WORKSPACE_QUERY_FILTER_LIMIT) unavailable()
        if (origin.target.purpose === "status") {
            return queryPlan({ ...query, filters, offset: 0, limit: 1 }, "rows", {
                signal: options.signal, prepared, rowIdentity: origin.target.identity,
            })
        }
    }
    const page = applyTableOrder({
        ...query, filters, limit: params.table?.pageSize ?? query.limit, offset: params.offset ?? query.offset,
    }, params.table?.sorts?.[0] ?? params.orderBy)
    let constraint: ParentConstraint | undefined
    if (parent) {
        if (!keyType || !source || !params.parent) invalidParams("无法验证父表记录。")
        const dynamic = controlFilters(parent.controls, params.parent.controls, source.engine)
        constraint = {
            query: checkedQuery({ ...parent.query, filters: [...parent.query.filters, ...dynamic] }),
            key: normalizeParentKey(params.parent.key, keyType),
            relationId: parent.rowsFrom.relationId,
            mappingFingerprint: parent.rowsFrom.mappingFingerprint,
            ...(link && { link }),
        }
    }
    return queryPlan(page, options.tableTotal ? "tableTotal" : "rows", {
        signal: options.signal, pageInfo: options.pageInfo, prepared, parent: constraint, table: params.table, link: parent ? undefined : link,
    })
}

export async function executeWorkspaceComponent(
    sources: WorkspaceSources,
    document: WorkspaceDocument,
    componentId: string,
    params: WorkspaceRuntimeParams = {},
    options: ComponentReadOptions = {},
    origin: ComponentOrigin = { kind: "preview", catalog: new ReadActionCatalog() },
) {
    const plan = await prepareComponentQuery(sources, document, componentId, params, options, origin)
    const { parent, prepared } = plan.options
    assertReadEnabled(origin.catalog, Boolean(parent))
    const rows = await sources.execute(plan.query, plan.resultMode, plan.options)
    assertComponentScope(sources, origin.catalog, { parent, prepared })
    return rows
}

// Check every subscriber after a shared read or a compile-only inspection.
export function assertComponentScope(sources: WorkspaceSources, catalog: ReadActionCatalog,
    { parent, prepared }: Awaited<ReturnType<typeof prepareComponentQuery>>["options"]) {
    assertReadEnabled(catalog, Boolean(parent))
    if (prepared && (parent || sources.isScopeCurrent) &&
        !sources.isScopeCurrent?.(prepared.id, prepared.schema.preferences.revision, prepared.schema.fileRevision)) {
        throw new ServiceError("conflict", "数据源范围或表关系已更新，请刷新后重试。", "workspace_source_changed")
    }
}
