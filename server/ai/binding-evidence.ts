import type { ActionReference } from "../../shared/schemas/action-binding.js"
import { actionOperations } from "../../shared/action-operations.js"
import type { WorkspaceDocument, WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { actionFieldEvidence, type ReadAction } from "../actions/read-catalog.js"
import { resolveBindingTable, type WorkspaceBindingSource, type WorkspaceBindingSources } from "../workspaces/runtime-validation.js"
import type { WorkspaceToolDataset } from "./tools/types.js"
import { containingSubview } from "../../shared/workspace-subviews.js"
import { isReadStatement } from "../datasources/sql/syntax.js"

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
    readonly #remembered = new Map<string, Set<string>>()
    // New or changed actions need a fresh field description in this turn.
    // A visible SQL definition can support a query, but cannot supply that evidence.
    readonly #describedColumns = new Map<string, Set<string>>()
    readonly #relations = new Set<string>()

    readonly #actionFields = new Map<string, { fields: readonly string[] }>()

    recordAction(action: ReadAction) {
        const evidence = actionFieldEvidence(action)
        if (!evidence) return
        const { table, fields } = evidence
        const key = JSON.stringify([action.sourceId, table, action.id, action.version])
        if (fields?.every((name): name is string => typeof name === "string")) this.#actionFields.set(key, { fields })
    }

    observedAction({ operation, version }: ActionReference, { datasourceId, table, fields }: WorkspaceQuery) {
        const evidence = this.#actionFields.get(JSON.stringify([datasourceId, table, operation, version]))
        if (!evidence) return false
        const { fields: allowed } = evidence
        const seen = this.#describedColumns.get(JSON.stringify([datasourceId, table]))
        const required = actionOperations[operation].event === "pageSubmit" ? fields.filter((field) => allowed.includes(field)) : allowed
        return required.length > 0 && required.every((name) => seen?.has(name))
    }

    private add(id: string, table: string, fields: string[], index = this.#columns) {
        const key = JSON.stringify([id, table])
        const known = index.get(key) ?? new Set<string>()
        for (const field of fields) known.add(field)
        index.set(key, known)
    }

    recordReadFields(id: string, table: string, columns: string[]) {
        this.add(id, table, columns, this.#remembered)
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
        if (!source) return
        const { dataset } = resolveBindingTable(query, source)
        for (const [table, columns] of dataset.dependencies) this.add(query.datasourceId, table, [...columns])
        for (const relation of dataset.relations) this.#relations.add(JSON.stringify([query.datasourceId, relation]))
    }

    observedMapping(id: string, parent: string, child: string, mapping: { keyField: string; childField: string; relationId: string }) {
        return this.#relations.has(JSON.stringify([id, mapping.relationId])) &&
            this.#columns.get(JSON.stringify([id, parent]))?.has(mapping.keyField) &&
            this.#columns.get(JSON.stringify([id, child]))?.has(mapping.childField)
    }

    forStatement(sources: WorkspaceBindingSources, sql: string) {
        return this.projectFields(sources, isReadStatement(sql))
    }

    project(sources: WorkspaceBindingSources, current?: WorkspaceDocument, targetId?: string) {
        return this.projectFields(sources, true, current, targetId)
    }

    private projectFields(sources: WorkspaceBindingSources, read: boolean, current?: WorkspaceDocument, targetId?: string) {
        // Only recordDefinition can turn a visible query into field evidence. In
        // particular, an API's SQL alias is not evidence of a same-named input.
        const retained = new Set<string>()
        if (current && !targetId) {
            const { components, queries } = rootBindings(current)
            for (const component of components) {
                if (component.type !== "table" || !component.rowsFrom) continue
                const query = queries.find(q => q.id === component.queryId)
                if (query) retained.add(JSON.stringify([query.datasourceId, component.rowsFrom.relationId]))
            }
        }
        const result = new Map<string, WorkspaceBindingSource>()
        for (const [id, source] of sources) {
            const tables = source.tables.flatMap((table) => {
                const key = JSON.stringify([id, table.name])
                const seen = this.#columns.get(key)
                const remembered = read ? this.#remembered.get(key) : undefined
                if (!seen && !remembered) return []
                return [{ ...table, columns: table.columns.filter(({ name }) => seen?.has(name) || remembered?.has(name)) }]
            })
            const relations = source.relations?.filter((relation) => {
                const key = JSON.stringify([id, relation.id])
                return this.#relations.has(key) || retained.has(key)
            })
            result.set(id, { ...source, tables, relations })
        }
        return result
    }
}
