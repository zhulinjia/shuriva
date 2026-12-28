import { fieldPolicy, tablePolicy } from "../../shared/schemas/source-access.js"
import { isApiEngine, type DatasourceEngine } from "../../shared/schemas/datasource.js"
import { queryOperation, querySchema } from "../../shared/schemas/workspace-query.js"
import { queryDialect } from "./dialects/sql.js"
import { effectiveAccess } from "./access-policy.js"
import { snapshot } from "./catalog-diff.js"
import type { DatasourceService } from "./service.js"

const maxValues = 20
export type InspectionTarget = {
    id: string
    engine: DatasourceEngine
    metadataRevision: number
    fileRevision?: number
    table: string
    field: string
}
export type FieldValues = { status: "success"; values: (string | number | boolean)[]; source?: "distinct_and_enum" } |
    { status: "access_denied" | "unsupported" | "empty" | "too_many_values" | "timeout" | "scope_changed" | "unavailable" }

// Never accept a model-supplied query. The extra row detects overflow, including
// on sources where most rows happen to have the same value.
export async function inspectField(sources: Pick<DatasourceService, "describe" | "isScopeCurrent" | "execute">,
    target: InspectionTarget, parent: AbortSignal, structure?: string): Promise<FieldValues> {
    const { id, engine, table, field, metadataRevision, fileRevision } = target
    const current = () => sources.isScopeCurrent(id, metadataRevision, fileRevision)
    parent.throwIfAborted()
    if (isApiEngine(engine)) return { status: "unsupported" }
    if (!current()) return { status: "scope_changed" }
    let signal = parent
    try {
        const schema = await sources.describe(id, parent)
        if (schema.preferences.revision !== metadataRevision || schema.fileRevision !== fileRevision || !current())
            return { status: "scope_changed" }
        if (structure !== undefined && snapshot(schema).version !== structure) return { status: "scope_changed" }
        const access = effectiveAccess(schema.preferences.access, schema.tables)
        if (!fieldPolicy(tablePolicy(access, table), field)?.allowAiValues) return { status: "access_denied" }
        const { quote } = queryDialect(engine)
        const sql = "SELECT DISTINCT " + quote(field) + " FROM " + quote(table) + " WHERE " + quote(field) + " IS NOT NULL"
        const query = querySchema.parse({ id: "inspection", datasourceId: id, operation: queryOperation, table,
            sql, fields: [field], limit: maxValues + 1 })
        // SQLite and file sources start separate bounded processes for preflight
        // and execution. Their startup cost is part of the turn's deadline.
        const timeout = engine === "sqlite" || engine === "file" ? 10000 : 3000
        signal = AbortSignal.any([parent, AbortSignal.timeout(timeout)])
        const rows = await sources.execute(query, "rows", { prepared: { id, schema }, signal })
        signal.throwIfAborted()
        if (!current()) return { status: "scope_changed" }
        if (rows.length > maxValues) return { status: "too_many_values" }
        const values: (string | number | boolean)[] = []
        for (const row of rows) {
            const value = row[field]
            if (value == null) continue
            if ((typeof value === "string" && value.length <= 64 && value.trim() && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) ||
                (typeof value === "number" && Number.isSafeInteger(value)) || typeof value === "boolean") values.push(value)
            else return { status: "unsupported" }
        }
        if (new Set(values.map(String)).size !== values.length) return { status: "unsupported" }
        // A filter can also offer declared enum choices absent from the current
        // records. They are values, subject to the same permission and limits.
        const choices = schema.tables.find(t => t.name === table)?.columns.find(c => c.name === field)?.enumValues
        if (choices?.length && values.length) {
            if (choices.length > maxValues) return { status: "too_many_values" }
            const seen = new Set(values.map(String))
            for (const choice of choices) {
                if (!choice.trim() || choice.length > 64 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(choice)) return { status: "unsupported" }
                if (seen.has(choice)) continue
                if (values.length === maxValues) return { status: "too_many_values" }
                seen.add(choice)
                values.push(choice)
            }
            if (values.length > rows.length) return { status: "success", values, source: "distinct_and_enum" }
        }
        return values.length ? { status: "success", values } : { status: "empty" }
    } catch {
        parent.throwIfAborted()
        return { status: !current() ? "scope_changed" : signal.aborted ? "timeout" : "unavailable" }
    }
}
