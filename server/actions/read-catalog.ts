import type { ActionBinding, ActionReference } from "../../shared/schemas/action-binding.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { WorkflowPolicy } from "./workflow-policy.js"
import { unavailable } from "./bindings.js"
import type { NotePolicy } from "./note-policy.js"
import { isApiEngine, type DatasourceEngine } from "../../shared/schemas/datasource.js"
import { queryOperation, WORKSPACE_QUERY_FILTER_LIMIT, WORKSPACE_QUERY_ROW_LIMIT } from "../../shared/schemas/workspace.js"
import type { DatasourceTable } from "../../shared/schemas/datasource-metadata.js"
import { resolveRowsRelation } from "../datasources/related-rows.js"
import type { QueryRelation } from "../datasources/query-relations.js"

import { exportColumns } from "../datasources/access-policy.js"
import { tablePolicy, type SourceAccess } from "../../shared/schemas/source-access.js"

type Scope = {
    access?: SourceAccess
    id: string
    engine: DatasourceEngine
    tables: readonly DatasourceTable[]
    primaryKeyTables: readonly DatasourceTable[]
    relations: readonly QueryRelation[]
    warnings: readonly string[]
}

export function isRowsMetadataComplete(warnings: readonly string[]) {
    return !warnings.some((code) => code === "tables_truncated" || code === "columns_truncated" ||
        code === "details_unavailable" || code.startsWith("keys_"))
}

const readers = {
    "schema.describe": {
        version: 1, inputs: ["sourceId", "tableName"], resultKind: "metadata",
        constraints: () => ({ records: false }),
    },
    [queryOperation.id]: {
        version: queryOperation.version, inputs: ["WorkspaceQuery"], resultKind: "rows",
        constraints: (source: Scope) => {
            if (source.warnings.some((code) => code === "tables_truncated" || code === "columns_truncated")) return
            return {
                maxRows: WORKSPACE_QUERY_ROW_LIMIT, maxFilters: isApiEngine(source.engine) ? 0 : WORKSPACE_QUERY_FILTER_LIMIT,
                lookup: !isApiEngine(source.engine) && source.relations.some(({ id }) => !!id),
            }
        },
    },
    "data.relatedRows": {
        version: 1, inputs: ["componentId", "relationId"], resultKind: "rows",
        constraints: (source: Scope) => {
            if (!isRowsMetadataComplete(source.warnings) || !source.relations.some(({ id }) => id &&
                resolveRowsRelation(source.id, source.engine, source.primaryKeyTables, source.relations, id))) return
            return { singlePrimaryKey: true, sameSource: true, parentRequired: true, maxRows: WORKSPACE_QUERY_ROW_LIMIT }
        },
    },
} as const

type OperationId = keyof typeof readers

/** Trusted assembly only. Never accept definitions or an execution target from the caller. */
export class ReadActionCatalog {
    readonly #installed: readonly OperationId[]

    constructor(installed: readonly OperationId[] = Object.keys(readers) as OperationId[], readonly notes?: NotePolicy,
        readonly workflows?: WorkflowPolicy) {
        if (new Set(installed).size !== installed.length || !installed.includes("schema.describe") ||
            (installed.includes("data.relatedRows") && !installed.includes("data.query")) ||
            installed.some((id) => !Object.hasOwn(readers, id))) throw new Error("Invalid read action registration")
        this.#installed = [...installed]
    }

    has(id: OperationId) {
        return this.#installed.includes(id)
    }

    stamp(id: string, operation: ActionReference["operation"]) {
        if (!this.has("data.query")) return
        return operation === "support.note.update" ? this.notes?.stamp(id) : this.workflows?.stamp(id, operation)
    }

    bind(reference: ActionReference, query: WorkspaceQuery, tables: readonly DatasourceTable[], access?: SourceAccess): ActionBinding {
        if (reference.operation === "file.export") {
            const descriptor = this.workflows?.describe(query.datasourceId, reference.operation, tables, access)
            if (!descriptor || !("columns" in descriptor) || !exportColumns(access, query, descriptor.columns).length) unavailable()
        } else if (tablePolicy(access, query.table)) unavailable()
        if (!this.has("data.query")) unavailable()
        if (reference.operation === "support.note.update") return this.notes?.bind(reference, query, tables) ?? unavailable()
        return this.workflows?.bind(reference, query, tables) ?? unavailable()
    }

    authorize(query: WorkspaceQuery, action: ActionBinding, access?: SourceAccess) {
        if (!this.has("data.query")) unavailable()
        if (action.operation !== "file.export" && tablePolicy(access, query.table)) unavailable()
        if (action.operation === "support.note.update") {
            if (!this.notes) unavailable()
            this.notes.authorize(query, action)
        } else {
            if (!this.workflows) unavailable()
            this.workflows.authorize(query, action, access)
        }
    }

    describe(source: Scope) {
        if (!source.tables.length) return []
        const actions = this.#installed.flatMap((id) => {
            const reader = readers[id]
            const constraints = reader.constraints(source)
            return constraints ? [{
                sourceId: source.id, engine: source.engine, id, version: reader.version,
                inputs: reader.inputs, resultKind: reader.resultKind, constraints,
            }] : []
        })
        if (!this.has("data.query") || source.warnings.length || isApiEngine(source.engine)) return actions
        const common = { version: 1, sourceId: source.id, engine: source.engine, inputs: ["trigger.componentId"] }
        const unrestricted = source.tables.filter(t => !tablePolicy(source.access, t.name))
        const note = source.engine === "postgresql" && this.notes?.describe(source.id, unrestricted)
        const page = this.workflows?.describe(source.id, "file.export", source.tables, source.access)
        const refund = this.workflows?.describe(source.id, "refund.request", unrestricted)
        return [
            ...actions,
            ...(note ? [{ ...common, id: "support.note.update" as const, resultKind: "confirmation",
                constraints: { ...note, savedOnly: true, singleRow: true } }] : []),
            ...(page && "columns" in page ? [{ ...common, id: "file.export" as const, resultKind: "download",
                constraints: page }] : []),
            ...(refund && "keyField" in refund ? [{ ...common, id: "refund.request" as const, resultKind: "confirmation",
                constraints: refund }] : []),
        ]
    }
}

export type ReadAction = ReturnType<ReadActionCatalog["describe"]>[number]
