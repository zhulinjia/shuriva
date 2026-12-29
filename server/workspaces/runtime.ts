import { transformProjection } from "./transform-policy.js"
import { containingSubview, subviewOf } from "../../shared/workspace-subviews.js"
import { canUseOutput } from "../datasources/access-policy.js"
import type { WorkspaceDocument, WorkspaceRuntimeParams } from "../../shared/schemas/workspace.js"
import { changedActionBindings, unavailable } from "../actions/bindings.js"
import { ReadActionCatalog } from "../actions/read-catalog.js"
import { invalidParams } from "../datasources/filter-values.js"
import { sourceSnapshot, type BindingRevisions } from "../datasources/service.js"
import { ServiceError } from "../errors.js"
import { planMutation } from "../datasources/sql/mutation.js"
import { assertReadEnabled, changedBindingQueries } from "./bindings.js"
import { workspaceSourceIds } from "../../shared/workspace-sources.js"
import { getWorkspaceComponentBinding, validateWorkspaceBindings, validateWorkspaceComponentBinding, type WorkspaceBindingSource } from "./runtime-validation.js"
import { readBindingSource, bindingMetadata, type WorkspaceSources } from "./runtime-source.js"
import { prepareComponentQuery, type ComponentReadOptions, type ComponentOrigin } from "./runtime-read.js"
import { componentPreflights } from "./component-plan.js"

export type { WorkspaceSources } from "./runtime-source.js"
export { prepareComponentQuery, type ComponentReadOptions, type ComponentOrigin, type ActionTarget } from "./runtime-read.js"

export async function resolveApiComponent(sources: WorkspaceSources, document: WorkspaceDocument, componentId: string,
    draft: boolean, signal: AbortSignal, capture?: ComponentReadOptions["capture"]) {
    const binding = getWorkspaceComponentBinding(document, componentId)
    const { query } = binding
    if (!query.api) throw new ServiceError("invalid_input", "组件未绑定 API 查询。")
    const source = await readBindingSource(sources, query.datasourceId, signal)
    const target = document.components.find(item => item.id === componentId)
    validateWorkspaceComponentBinding(binding, new Map([[query.datasourceId, bindingMetadata(source, draft)]]), projection => {
        if (!capture || !target || target.type === "placeholder") return
        const { preferences, fileRevision } = source.prepared.schema
        capture({ document, params: {}, metadata: preferences.revision, snapshot: fileRevision, related: false,
            projection: transformProjection(target, query, source.engine, projection,
                field => canUseOutput(preferences.access, query, field, projection)) })
    })
    return query
}

// Editing an existing binding may read its sealed configuration, never business rows.
export async function validateTransformSource(sources: WorkspaceSources, document: WorkspaceDocument, componentId: string, target: string) {
    const item = document.components.find(c => c.id === componentId)
    if (item && containingSubview(document, item)) invalidParams("子视图不支持显示脚本。")
    const binding = getWorkspaceComponentBinding(document, componentId)
    const id = binding.query.datasourceId
    const source = await readBindingSource(sources, id)
    // Saved script access follows the same read and script projection as its saved component.
    // AI visibility still gates draft queries. Never validate source access against a partial schema.
    const { fileRevision, preferences } = source.prepared.schema
    validateWorkspaceComponentBinding(binding, new Map([[id, bindingMetadata(source, false, true)]]), projection => {
        const allowed = (field: string) => canUseOutput(preferences.access, binding.query, field, projection)
        if (item?.type === "count" ? target !== "count" || !binding.query.fields.every(allowed) : !allowed(target)) {
            throw new ServiceError("forbidden", "当前字段不允许使用脚本。", "workspace_transform_denied")
        }
    })
    return { id, related: !!binding.parent, metadata: preferences.revision, snapshot: fileRevision }
}

function validateEditScope(sources: WorkspaceSources, document: WorkspaceDocument, previous: WorkspaceDocument | undefined, restoring: boolean) {
    for (const action of document.sqlActions ?? []) {
        const engine = sources.getPublic(action.datasourceId)?.engine
        if (engine === "file") invalidParams("文件快照不能绑定写入。")
        if (engine !== "sqlite" && engine !== "postgresql" && engine !== "mysql") invalidParams("SQL 操作只能绑定数据库。")
        planMutation(action.sql)
    }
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
}

function bindingChanges(document: WorkspaceDocument, previous: WorkspaceDocument | undefined, restoring: boolean, recheck?: ReadonlySet<string>) {
    const changed = changedBindingQueries(document, previous)
    for (const queryId of recheck ?? []) changed.add(queryId)
    const actions = changedActionBindings(document, previous)
    for (const { query } of actions) changed.add(query.id)
    // A user-defined relation can keep its ID while its endpoints change between saves.
    const related = new Set<string>()
    for (const component of document.components) {
        if (component.type === "table" && component.rowsFrom) related.add(component.queryId)
        if (restoring && "transforms" in component && component.transforms?.length) {
            changed.add(component.queryId)
        }
    }
    return { changed, related, actions }
}

export async function validateWorkspaceForSave(
    sources: WorkspaceSources,
    document: WorkspaceDocument,
    catalog: ReadActionCatalog,
    previous?: WorkspaceDocument,
    restoring = false,
    recheck?: ReadonlySet<string>,
): Promise<{ datasourceIds: string[]; revisions: BindingRevisions; catalogVersion(id: string): string | undefined }> {
    validateEditScope(sources, document, previous, restoring)
    const datasourceIds = workspaceSourceIds(document)
    const { changed, related, actions } = bindingChanges(document, previous, restoring, recheck)
    if (changed.size) assertReadEnabled(catalog, [...related].some((id) => changed.has(id)))
    const checked = new Set(document.queries.filter((query) => changed.has(query.id) || related.has(query.id))
        .map((query) => query.datasourceId))
    // Managed snapshots can be replaced independently of a workspace revision.
    for (const id of datasourceIds) if (sources.getPublic(id)?.engine === "file") checked.add(id)
    const apiActions = document.apiActions ?? []
    for (const action of apiActions) checked.add(action.datasourceId)
    const metadata = new Map(await Promise.all([...checked].map(async id => [id, await readBindingSource(sources, id)] as const)))
    for (const action of apiActions) {
        const source = metadata.get(action.datasourceId)
        const operation = source?.prepared.schema.apiActions?.find(op => op.operationId === action.operationId)
        if (!operation || operation.revision !== action.revision) {
            throw new ServiceError("conflict", "接口操作已停用或发生变化，请删除或重新绑定。", "workspace_source_changed")
        }
    }
    // A targeted edit may share a source with a saved query outside the current AI scope.
    const retained = new Set(document.queries.filter((q) => metadata.has(q.datasourceId) && !changed.has(q.id)).map((q) => q.id))
    for (const [selected, scoped] of [[changed, true], [retained, false]] as const) {
        if (!selected.size) continue
        const bindings = new Map<string, WorkspaceBindingSource>()
        for (const query of document.queries) {
            const id = query.datasourceId
            if (selected.has(query.id) && !bindings.has(id)) bindings.set(id, bindingMetadata(metadata.get(id)!, scoped))
        }
        validateWorkspaceBindings(document, bindings, selected)
        if (scoped) for (const { query, action } of actions) {
            const source = bindings.get(query.datasourceId)
            if (!source || source.warnings?.length) unavailable()
            catalog.bind(action, query, source.tables, source.access)
            catalog.authorize(query, action, source.access)
        }
    }
    // Validate the very SQL being persisted, even for requests that bypass the editor preview.
    if (sources.prepareRead) for (const query of document.queries) {
        if (query.api || !changed.has(query.id)) continue
        const source = metadata.get(query.datasourceId)
        if (!source) unavailable()
        for (const plan of componentPreflights(document, query)) {
            await sources.prepareRead(plan.query, undefined, { ...plan.options, prepared: source.prepared }, plan.resultMode)
        }
    }
    const revisions = new Map([...metadata].map(([id, source]) => {
        const { fileRevision, preferences } = source.prepared.schema
        return [id, { snapshot: fileRevision, metadata: preferences.revision }]
    }))
    return { datasourceIds, revisions, catalogVersion(id) {
        const schema = metadata.get(id)?.prepared.schema
        return schema && !schema.warnings.length ? sourceSnapshot(schema).version : undefined
    } }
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
