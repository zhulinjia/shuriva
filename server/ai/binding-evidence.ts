import type { ActionReference } from "../../shared/schemas/action-binding.js"
import type { WorkspaceDocument, WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { ReadAction } from "../actions/read-catalog.js"
import { getWorkspaceComponentBinding, resolveBindingTable, type WorkspaceBindingSource, type WorkspaceBindingSources } from "../workspaces/runtime-validation.js"
import type { WorkspaceToolDataset } from "./tools/types.js"
import { containingSubview } from "../../shared/workspace-subviews.js"

// The public workspace description and reusable binding evidence must cover the same surface.
export function rootBindings(document: WorkspaceDocument) {
    const components = document.components.filter(item => !containingSubview(document, item))
    const used = new Set(components.flatMap(item => item.type === "placeholder" ? [] : [item.queryId]))
    return { components, queries: document.queries.filter(q => used.has(q.id)) }
}

/** Only previously validated bindings and metadata pages actually delivered to the model
 * can justify fields. Runtime validation still runs against the complete authorized schema. */
export class BindingEvidence {
    readonly #apiActions = new Map<string, string>()

    recordApiAction(datasourceId: string, operationId: string, revision: string) {
        this.#apiActions.set(JSON.stringify([datasourceId, operationId]), revision)
    }

    observedApiRevision(datasourceId: string, operationId: string) {
        return this.#apiActions.get(JSON.stringify([datasourceId, operationId]))
    }

    readonly #columns = new Map<string, Set<string>>()
    // New or changed actions need a fresh field description in this turn.
    // A visible SQL definition can support a query, but cannot supply that evidence.
    readonly #describedColumns = new Map<string, Set<string>>()
    readonly #relations = new Set<string>()

    readonly #actionFields = new Map<string, { fields: readonly string[] }>()

    recordAction(action: ReadAction) {
        if (action.id !== "support.note.update" && action.id !== "file.export" && action.id !== "refund.request") return
        const key = JSON.stringify([action.sourceId, action.constraints.table, action.id, action.version])
        const fields = action.id === "file.export" ? action.constraints.columns
            : action.id === "refund.request" ? [action.constraints.keyField]
            : [action.constraints.keyField, action.constraints.noteField]
        if (fields?.every((name): name is string => typeof name === "string")) this.#actionFields.set(key, { fields })
    }

    observedAction({ operation, version }: ActionReference, { datasourceId, table, fields }: WorkspaceQuery) {
        const evidence = this.#actionFields.get(JSON.stringify([datasourceId, table, operation, version]))
        if (!evidence) return false
        const { fields: allowed } = evidence
        const seen = this.#describedColumns.get(JSON.stringify([datasourceId, table]))
        const required = operation === "file.export" ? fields.filter((field) => allowed.includes(field)) : allowed
        return required.length > 0 && required.every((name) => seen?.has(name))
    }

    private add(id: string, table: string, fields: string[], index = this.#columns) {
        const key = JSON.stringify([id, table])
        const known = index.get(key) ?? new Set<string>()
        for (const field of fields) known.add(field)
        index.set(key, known)
    }

    recordPage(id: string, table: string, columns: string[], relations: WorkspaceToolDataset["relations"]) {
        this.add(id, table, columns)
        this.add(id, table, columns, this.#describedColumns)
        for (const relation of relations) {
            if (relation.id) this.#relations.add(JSON.stringify([id, relation.id]))
        }
    }

    // Only the physical dependencies of the visible, authorized definition count.
    // An output name or an unexpanded directory entry is not field evidence.
    recordDefinition(query: WorkspaceQuery, sources: WorkspaceBindingSources) {
        const source = sources.get(query.datasourceId)
        if (!source || !query.sql) return
        const { dataset } = resolveBindingTable(query, source)
        if (!dataset) return
        for (const [table, columns] of dataset.dependencies) this.add(query.datasourceId, table, [...columns])
        for (const relation of dataset.relations) this.#relations.add(JSON.stringify([query.datasourceId, relation]))
    }

    observedColumns(id: string, table: string): ReadonlySet<string> | undefined {
        return this.#columns.get(JSON.stringify([id, table]))
    }

    observedMapping(id: string, parent: string, child: string, mapping: { keyField: string; childField: string; relationId: string }) {
        return this.#relations.has(JSON.stringify([id, mapping.relationId])) &&
            this.#columns.get(JSON.stringify([id, parent]))?.has(mapping.keyField) &&
            this.#columns.get(JSON.stringify([id, child]))?.has(mapping.childField)
    }

    private retainQuery(query: WorkspaceQuery, fields: string[]) {
        // Saved SQL and its output aliases never authorize a new physical dependency.
        if (query.api) this.add(query.datasourceId, query.table, fields)
    }

    private retain(current: WorkspaceDocument, sources: WorkspaceBindingSources, targetId?: string) {
        if (targetId) {
            const { query, controls, period } = getWorkspaceComponentBinding(current, targetId)
            const source = sources.get(query.datasourceId)
            if (!source) return
            const fields = [...query.fields, ...query.filters.map(({ field }) => field), ...(controls ?? []).map(({ field }) => field)]
            if (period) fields.push(period.field)
            if (query.orderBy) fields.push(query.orderBy.field)
            this.retainQuery(query, fields)
            return
        }
        for (const query of current.queries) {
            const source = sources.get(query.datasourceId)
            if (!source) continue
            const fields = [...query.fields, ...query.filters.map(({ field }) => field)]
            if (query.orderBy) fields.push(query.orderBy.field)
            for (const component of current.components) {
                if (component.type === "placeholder" || component.queryId !== query.id) continue
                for (const control of component.pageFilters ?? []) fields.push(control.field)
                if (component.period) fields.push(component.period.field)
                if (component.type === "count") {
                    for (const filter of component.filters ?? []) fields.push(filter.field)
                }
                if (component.type === "table") {
                    if (component.rowsFrom) {
                        this.#relations.add(JSON.stringify([query.datasourceId, component.rowsFrom.relationId]))
                        fields.push(component.rowsFrom.childField)
                    }
                    for (const control of component.controls ?? []) fields.push(control.field)
                }
            }
            this.retainQuery(query, fields)
        }
    }

    project(sources: WorkspaceBindingSources, current?: WorkspaceDocument, targetId?: string) {
        // Failed attempts and presentation probes must not grant evidence to later proposals.
        const retained = new BindingEvidence()
        if (current) retained.retain({ ...current, ...rootBindings(current) }, sources, targetId)
        const result = new Map<string, WorkspaceBindingSource>()
        for (const [id, source] of sources) {
            const tables = source.tables.flatMap((table) => {
                const key = JSON.stringify([id, table.name])
                const seen = this.#columns.get(key)
                const existing = retained.#columns.get(key)
                return seen || existing ? [{ ...table, columns: table.columns.filter(({ name }) => seen?.has(name) || existing?.has(name)) }] : []
            })
            const relations = source.relations?.filter((relation) => {
                const key = JSON.stringify([id, relation.id])
                return this.#relations.has(key) || retained.#relations.has(key)
            })
            result.set(id, { ...source, tables, relations })
        }
        return result
    }
}
