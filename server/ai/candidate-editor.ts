import { controlIntent, pageFilterIntents } from "./control-plan.js"
import { modelLayout, layoutPage } from "./layout-context.js"
import { triggerQuery } from "../actions/bindings.js"
import { publicColumns, publicRecordView } from "./table-presentation.js"
import { publicAnalysis, publicAppearance } from "./chart-config.js"
import { chartModelNames } from "../workspaces/editing/chart-series.js"
import { publicChartTime, publicPeriod, publicTimeCaptions } from "./time-projection.js"
import { resolveRowsRelation } from "../datasources/related-rows.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import { ServiceError } from "../errors.js"
import { getWorkspaceComponentBinding, validateWorkspaceBindings, validateWorkspaceComponentBinding } from "../workspaces/runtime-validation.js"
import { rootBindings } from "./binding-evidence.js"
import type { GenerationScope, GenerationTarget } from "./generation-sources.js"
import { prepareCountEdit } from "./workspace-count-edit.js"
import { redactFilters } from "./workspace-filter-values.js"
import { projectTarget } from "./targeted-edit.js"

/** Expose references, never the server's mapping snapshot. */
export function describeForModel(document: WorkspaceDocument) {
    const { version, title, description } = document
    const { components, queries: bindings } = rootBindings(document)
    const queries = bindings.map(({ api: _api, ...query }) => query)
    const actions = document.actions?.map(({ id, operation, version, trigger }) => ({ id, operation, version, trigger }))
    const pageIds = new Set<string>()
    const visible = { version, title, description, layout: modelLayout(document), ...(actions && { actions }), components: components.map((component) => {
        const scope = component.type === "placeholder" ? {} : {
            ...(component.period && { period: publicPeriod(component.period) }),
            ...(component.pageFilters && { pageFilters: pageFilterIntents(component.pageFilters, pageIds) }),
        }
        if (component.type === "chart") {
            const { transforms: _private, time, appearance: _style, analysis, ...visible } = component
            const style = publicAppearance(component)
            const stats = publicAnalysis(analysis)
            return { ...visible, ...scope, ...(time && { time: publicChartTime(time) }), ...(style && { appearance: style }),
                ...chartModelNames(component),
                ...(stats && { analysis: stats }) }
        }
        if (component.type !== "table") {
            const visible = { ...component }
            if ("transforms" in visible) delete visible.transforms
            if ("kpi" in visible) delete visible.kpi
            return { ...visible, ...scope }
        }
        const { columns, views: _views, rowsFrom, transforms: _transforms, recordView, ...base } = component
        const projected = publicColumns(columns)
        return {
            ...base, ...scope,
            ...(component.controls && { controls: component.controls.map(controlIntent) }),
            ...(recordView && { recordView: publicRecordView(recordView) }),
            ...(projected?.length && { columns: projected }),
            ...(rowsFrom && { rowsFrom: { componentId: rowsFrom.componentId, relationId: rowsFrom.relationId } }),
        }
    }) }
    return { ...publicTimeCaptions(document, visible), queries }
}

// Only definitions belonging to roots on the authorized surface are available.
// The original SQL and static parameters are separate from runtime values.
export function queryDefinitions(document: WorkspaceDocument) {
    return rootBindings(document).queries.flatMap(({ id, datasourceId, sql, parameters, limit, inputs, timeAxis }) =>
        sql ? [{ id, datasourceId, sql, limit, ...(parameters && { parameters }), ...(inputs && { inputs }),
            ...(timeAxis && { timeAxis }) }] : [])
}

export function workspaceDescription(document: WorkspaceDocument, count: boolean, outputBytes: number, queryId?: string, layoutNodeId?: string, cursor = 0) {
    if (layoutNodeId !== undefined) return layoutPage(document, layoutNodeId, cursor, outputBytes)
    const fits = (data: unknown) => Buffer.byteLength(JSON.stringify({ ok: true, data })) <= outputBytes
    const visible = describeForModel(document)
    if (queryId) {
        const result = { queries: visible.queries.filter(q => q.id === queryId) }
        if (!result.queries.length) return
        if (fits(result)) return result
        const selected = { queries: queryDefinitions(document).filter(q => q.id === queryId) }
        if (selected.queries.length && fits(selected)) return selected
        return { queries: [], message: "该查询定义超过单次工具输出上限，无法完整读取。请保留原查询或说明所需信息。" }
    }
    const full = count ? { component: visible.components[0], query: visible.queries[0], layout: visible.layout } : visible
    if (fits(full)) return full
    const queries = visible.queries.map(({ id, datasourceId }) => ({ id, datasourceId }))
    const compact = {
        version: visible.version, title: visible.title, queries,
        components: visible.components.map(c => ({
            id: c.id, type: c.type, title: c.title, ...(c.type !== "placeholder" && { queryId: c.queryId }),
        })),
        layoutRootId: visible.layout.id, message: "传 queryId 读完整查询或传 layoutNodeId 读取布局。",
    }
    return fits(compact) ? compact : { queries, layoutRootId: visible.layout.id, message: compact.message }
}

export function prepareEditor(editor: AssistantTurn["editor"], selection?: GenerationTarget) {
    const full = editor?.document
    const projection = full && editor?.targetComponentId ? projectTarget(full, editor.targetComponentId) : undefined
    let original = projection?.document ?? full
    if (full && selection && !editor?.targetComponentId) {
        const queries = full.queries.filter((query) => query.datasourceId === selection.sourceId && query.table === selection.tableName)
        const ids = new Set(queries.map(({ id }) => id))
        // The selected table cannot authorize either side of an otherwise hidden dependency.
        const selected = new Set(full.components.flatMap((item) =>
            item.type !== "placeholder" && ids.has(item.queryId) ? [item.id] : []))
        if (full.actions?.some((action) => selected.has(action.trigger.componentId))) {
            throw new ServiceError("invalid_input", "修改已绑定操作的表格时，请取消单表限制。", "ai_binding_unavailable")
        }
        if (full.components.some((item) => item.type === "table" && item.rowsFrom &&
            selected.has(item.id) !== selected.has(item.rowsFrom.componentId))) {
            throw new ServiceError("invalid_input", "关联列表需要同时核实父表和子表。请取消单表限制后重试。", "ai_binding_unavailable")
        }
        const components = full.components.filter((component) => component.type !== "placeholder" && ids.has(component.queryId))
        if (queries.length !== full.queries.length || components.length !== full.components.length) {
            original = queries.length ? workspaceDocumentSchema.parse({
                version: full.version, title: full.title, queries, components,
            }) : undefined
        }
    }
    const protectedDraft = redactFilters(original)
    const count = projection?.component.type === "count" ? prepareCountEdit(protectedDraft.current, projection.component.id) : undefined
    const previous = new Map(original?.queries.map((query) => [query.id, query]))
    return { protectedDraft, count, previous, original, projection, remainder: !projection && full !== original ? full : undefined }
}

export function mergeSubviewScope(full: WorkspaceDocument, before: WorkspaceDocument, after: WorkspaceDocument) {
    function merge<T extends { id: string }>(all: T[], initial: T[], updated: T[]) {
        const ids = new Set(initial.map(c => c.id))
        return [...all.flatMap(c => !ids.has(c.id) ? [c] : updated.filter(v => v.id === c.id)), ...updated.filter(c => !ids.has(c.id))]
    }
    return workspaceDocumentSchema.safeParse({ ...full, queries: merge(full.queries, before.queries, after.queries),
        components: merge(full.components, before.components, after.components) }).data
}

export function restoreUntouched(full: WorkspaceDocument, edited: WorkspaceDocument) {
    // A restricted edit is a server-applied operation, so it cannot add or remove IDs.
    return workspaceDocumentSchema.parse({
        ...full,
        title: edited.title,
        queries: full.queries.map((item) => edited.queries.find(({ id }) => id === item.id) ?? item),
        components: full.components.map((item) => edited.components.find(({ id }) => id === item.id) ?? item),
    })
}

export type Editor = ReturnType<typeof prepareEditor>

export function validateEditor(editor: Editor, scope: GenerationScope) {
    const { original: current, count, previous } = editor
    if (!current) return []
    try {
        // Binding validation uses the original operands, never the masked tokens.
        if (count) validateWorkspaceComponentBinding(getWorkspaceComponentBinding(current, count.component.id), scope.bindings)
        else {
            const changed = new Set<string>()
            // Validate a disposable copy only. Never refresh an old binding in the editor or on read.
            for (const action of current.actions ?? []) {
                const next = resolveAction(scope, current, action)
                if (!next) throw new Error("Unavailable action binding")
                // A renewed grant can be proposed only with fresh evidence. Keep the original fingerprint
                // until a replacement is explicitly reviewed and saved.
                if (next.bindingFingerprint !== action.bindingFingerprint) changed.add(action.trigger.componentId)
            }
            const probe = structuredClone(current)
            for (const component of probe.components) {
                if (component.type !== "table" || !component.rowsFrom) continue
                const query = previous.get(component.queryId)!
                const old = component.rowsFrom
                const next = resolveMapping(scope, query.datasourceId, query.table, old.relationId)
                const table = scope.bindings.get(query.datasourceId)?.tables.find((item) => item.name === query.table)
                if (!next || !table?.columns.some(({ name }) => name === old.childField) || next.keyField !== old.keyField) {
                    throw new Error("Unavailable binding")
                }
                if (next.mappingFingerprint !== old.mappingFingerprint) {
                    changed.add(component.id)
                    component.rowsFrom = { ...old, ...next }
                }
            }
            validateWorkspaceBindings(probe, scope.bindings)
            return [...changed]
        }
        return []
    } catch {
        throw new ServiceError("invalid_input", "当前工作台包含不可用的数据绑定，请确认所选数据源、读取权限和接口授权。", "ai_binding_unavailable")
    }
}

export function resolveMapping(scope: GenerationScope, sourceId: string, table: string, relationId: string) {
    const source = scope.bindings.get(sourceId)
    if (!source || !scope.supports(sourceId, "data.relatedRows")) return
    const mapping = resolveRowsRelation(source.id, source.engine, source.primaryKeyTables, source.relations, relationId)
    if (!mapping || mapping.childTable !== table) return
    const { keyField, childField, keyType, mappingFingerprint } = mapping
    return { keyField, childField, keyType, mappingFingerprint }
}

export function resolveAction(scope: GenerationScope, document: WorkspaceDocument,
    action: NonNullable<typeof document.actions>[number]) {
    try {
        const binding = scope.actionBinding(action, triggerQuery(document, action))
        if (!binding || binding.operation !== action.operation) return
        if ("keyField" in action && (!("keyField" in binding) || binding.keyField !== action.keyField)) return
        return binding
    } catch {
        return
    }
}
