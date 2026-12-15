import { isSelectableRowKey, querySchema, WORKSPACE_QUERY_FILTER_LIMIT } from "../../shared/schemas/workspace.js"
import type { WorkspaceControl, WorkspaceDocument, WorkspaceQuery, WorkspaceRuntimeParams } from "../../shared/schemas/workspace.js"
import { chartSupportsTransforms } from "../../shared/schemas/browser-transform.js"
import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import { changedActionBindings, unavailable } from "../actions/bindings.js"
import { ReadActionCatalog } from "../actions/read-catalog.js"
import { buildAiMetadata, completeKeyTables } from "../datasources/ai-metadata.js"
import type { ParentConstraint, QueryExecutionOptions, QueryResultMode, RowIdentity } from "../datasources/contracts.js"
import { invalidParams, parseFilterValue } from "../datasources/filter-values.js"
import { getQueryRelations, validateChartQuery } from "../datasources/query.js"
import { applyTableOrder } from "../datasources/query-binding.js"
import { validateTableQuery } from "../datasources/table-query.js"
import { normalizeParentKey } from "../datasources/related-rows.js"
import type { BindingRevisions, DatasourceService } from "../datasources/service.js"
import { ServiceError } from "../errors.js"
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

export type WorkspaceSources = Pick<DatasourceService, "getPublic" | "describe" | "execute"> & Partial<Pick<DatasourceService, "isScopeCurrent">>
export type ActionTarget = { identity: RowIdentity; purpose: "page" | "status" }
export type ComponentReadOptions = QueryExecutionOptions & { tableTotal?: boolean; capture?: (value: TransformProjection) => void }
export type ComponentOrigin = ({ kind: "saved"; target?: ActionTarget }
    | { kind: "preview"; baseline?: WorkspaceDocument; snapshot?: boolean }) & { catalog: ReadActionCatalog }

async function readBindingSource(sources: WorkspaceSources, id: string, signal?: AbortSignal) {
    const source = sources.getPublic(id)
    if (!source || source.id !== id) throw new ServiceError("invalid_input", "工作台的数据源不存在。")
    const schema = await sources.describe(id, signal)
    return { engine: source.engine, prepared: { id, schema } }
}

type ReadSource = Awaited<ReturnType<typeof readBindingSource>>

function hasChartLink(document: WorkspaceDocument, componentId: string) {
    return document.version === 2 && document.components.some((source) =>
        source.type === "chart" && source.links?.length && (source.id === componentId || source.links.includes(componentId)))
}

function bindingMetadata(source: ReadSource, scoped: boolean): WorkspaceBindingSource {
    const { id, schema } = source.prepared
    const partial = schema.warnings.some((warning) => warning.code === "tables_truncated" || warning.code === "columns_truncated")
    if (scoped && partial) {
        throw new ServiceError("invalid_input", "数据源结构不完整，请在读取完整结构后重试。", "workspace_source_unavailable")
    }
    // A saved binding belongs to the administrator. New draft bindings must still be
    // available to the assistant at preview, on every page, and at save time.
    const restricted = scoped && schema.preferences.aiScope.mode === "selected"
        ? buildAiMetadata(schema, schema.preferences, source.engine, id)
        : undefined
    const tables = restricted?.tables ?? schema.tables
    const relations = restricted?.relations ?? getQueryRelations(schema.tables, schema.preferences.relations, source.engine, id)
    const reservedLookupNames = restricted && new Map(schema.tables.map((table) => [
        table.name, new Set(table.columns.map(({ name }) => name.toLowerCase())),
    ]))
    return {
        engine: source.engine,
        tables,
        primaryKeyTables: partial ? [] : restricted ? completeKeyTables(schema.tables, tables) : schema.tables,
        relations,
        warnings: schema.warnings.map(({ code }) => code),
        reservedLookupNames,
    }
}

// Editing an existing binding may read its sealed configuration, never business rows.
export async function validateTransformSource(sources: WorkspaceSources, document: WorkspaceDocument, componentId: string) {
    if (hasChartLink(document, componentId)) invalidParams("图表联动组件不能使用显示脚本。")
    const binding = getWorkspaceComponentBinding(document, componentId)
    const id = binding.query.datasourceId
    const source = await readBindingSource(sources, id)
    validateWorkspaceComponentBinding(binding, new Map([[id, bindingMetadata(source, true)]]), "stored")
    const { fileRevision, preferences } = source.prepared.schema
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
    const datasourceIds = [...new Set(document.queries.map((query) => query.datasourceId))]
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
            catalog.bind(action, query, source.tables)
            catalog.authorize(query, action)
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

async function prepareComponentQuery(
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
    if (params.link && (origin.kind === "preview" ? origin.snapshot : origin.target)) {
        invalidParams("历史预览和记录操作不支持图表联动。")
    }
    const linked = params.link && getChartLinkBinding(document, params.link.componentId, componentId)
    const link = linked && params.link && { query: linked.query, params: params.link }
    if (link?.params.chart) validateChartQuery(link.params.chart, link.query)
    const requestedControls = Object.keys(params.controls ?? {}).length
    if (params.table !== undefined) {
        if (document.version !== 2 || component.type !== "table" || (origin.kind === "saved" && origin.target)) {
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
    const requiresSchema = origin.kind === "preview" || document.version === 2 || requestedControls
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
        if (linked) validateWorkspaceComponentBinding(linked, metadata, origin.kind === "saved" ? "stored" : "draft")
        const target = options.capture && !regrouped && !hasChartLink(document, componentId) &&
            document.version === 2 && document.components.find((item) => item.id === componentId &&
                (item.type !== "chart" || chartSupportsTransforms(item)))
        keyType = validateWorkspaceComponentBinding(binding, metadata, origin.kind === "saved" || origin.snapshot ? "stored" : "draft",
            !target || target.type === "count" || target.type === "placeholder" || options.tableTotal ? undefined
                : (projection) => options.capture?.({
                    projection: transformProjection(target, query, source.engine, projection),
                    metadata: source.prepared.schema.preferences.revision, snapshot: source.prepared.schema.fileRevision,
                    related: !!parent, document, params,
                }))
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
        }, "rows", { signal: options.signal, prepared: source.prepared, rowIdentity: { field: row.keyField, value: key } })
    }

    if (component.type !== "table" && component.type !== "count") {
        if (requestedControls || params.orderBy || params.offset !== undefined) invalidParams("该组件没有筛选、排序或分页参数。")
        if (component.type === "chart") {
            return queryPlan(query, "rows", { signal: options.signal, pageInfo: options.pageInfo, prepared, chart: params.chart, link })
        }
        return queryPlan(query, "rows", { signal: options.signal, prepared })
    }
    if (component.type === "count" && (params.offset !== undefined || params.orderBy)) invalidParams("统计指标只接受绑定的筛选条件。")
    if (params.orderBy && !query.fields.includes(params.orderBy.field)) invalidParams("只能按当前表格的显示字段排序。")
    const filters = [...query.filters]
    if (params.search) filters.push({ ...params.search, operator: "contains" })
    if (requestedControls && source) filters.push(...controlFilters(binding.controls, params.controls, source.engine))
    if (component.type === "count") return queryPlan({ ...query, filters }, "count", { signal: options.signal, prepared })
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
        }
    }
    return queryPlan(page, options.tableTotal ? "tableTotal" : "rows", {
        signal: options.signal, pageInfo: options.pageInfo, prepared, parent: constraint, table: params.table, link,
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
    // Check each subscriber after any shared execution, including when a relation was revoked mid-read.
    assertReadEnabled(origin.catalog, Boolean(parent))
    if (prepared && (parent || sources.isScopeCurrent) &&
        !sources.isScopeCurrent?.(prepared.id, prepared.schema.preferences.revision, prepared.schema.fileRevision)) {
        throw new ServiceError("conflict", "数据源范围或表关系已更新，请刷新后重试。", "workspace_source_changed")
    }
    return rows
}
