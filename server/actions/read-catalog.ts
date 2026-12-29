import type { ActionBinding, ActionReference } from "../../shared/schemas/action-binding.js"
import { actionOperations, exportOperation, noteOperation, refundOperation } from "../../shared/action-operations.js"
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
import { fieldPolicy, tablePolicy, type SourceAccess } from "../../shared/schemas/source-access.js"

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
                joins: !isApiEngine(source.engine) && source.relations.some(({ id }) => !!id),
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
        return operation === noteOperation.id ? this.notes?.stamp(id) : this.workflows?.stamp(id, operation)
    }

    bind(reference: ActionReference, query: WorkspaceQuery, tables: readonly DatasourceTable[], access?: SourceAccess): ActionBinding {
        if (reference.operation === exportOperation.id) {
            const descriptor = this.workflows?.describe(query.datasourceId, reference.operation, tables, access)
            if (!descriptor?.columns || !exportColumns(access, query, descriptor.columns).length) unavailable()
        } else if (!query.fields.every(name => fieldPolicy(tablePolicy(access, query.table), name))) unavailable()
        if (!this.has("data.query")) unavailable()
        if (reference.operation === noteOperation.id) return this.notes?.bind(reference, query, tables, access) ?? unavailable()
        return this.workflows?.bind(reference, query, tables, access) ?? unavailable()
    }

    authorize(query: WorkspaceQuery, action: ActionBinding, access?: SourceAccess) {
        if (!this.has("data.query")) unavailable()
        if (!query.fields.every(name => fieldPolicy(tablePolicy(access, query.table), name))) unavailable()
        if (action.operation === noteOperation.id) {
            if (!this.notes) unavailable()
            this.notes.authorize(query, action, access)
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
        function publicAction<I extends ActionReference["operation"]>(id: I) {
            const { version, resultKind } = actionOperations[id]
            return { sourceId: source.id, engine: source.engine, id, version, inputs: ["trigger.componentId"], resultKind }
        }
        const visible = source.tables.flatMap(table => {
            const rule = tablePolicy(source.access, table.name)
            return rule ? [{ ...table, columns: table.columns.filter(column => fieldPolicy(rule, column.name)) }] : []
        })
        const note = source.engine === "postgresql" && this.notes?.describe(source.id, visible)
        const page = this.workflows?.describe(source.id, exportOperation.id, source.tables, source.access)
        const refund = this.workflows?.describe(source.id, refundOperation.id, visible, source.access)
        return [
            ...actions,
            ...(note ? [{ ...publicAction(noteOperation.id),
                constraints: { ...note, savedOnly: true, singleRow: true } }] : []),
            ...(page && "columns" in page ? [{ ...publicAction(exportOperation.id), constraints: page }] : []),
            ...(refund && "keyField" in refund ? [{ ...publicAction(refundOperation.id), constraints: refund }] : []),
        ]
    }
}

export type ReadAction = ReturnType<ReadActionCatalog["describe"]>[number]

// Only the registered policy's public description can identify required fields.
// Page operations use the intersection with the selected output columns.
export function actionFieldEvidence(action: ReadAction) {
    const { id, constraints } = action
    if (id === noteOperation.id) return { table: constraints.table, fields: [constraints.keyField, constraints.noteField] }
    if (id === refundOperation.id && constraints.keyField) return { table: constraints.table, fields: [constraints.keyField] }
    if (id === exportOperation.id && constraints.columns) return { table: constraints.table, fields: constraints.columns }
}
