import { fieldPolicy, tablePolicy } from "../../shared/schemas/source-access.js"
import { dictionaryLimits } from "../../shared/dictionary-limits.js"
import { dictionaryEligibility, type DictionaryClassification } from "./dictionary-policy.js"
import { isApiEngine, type DatasourceEngine } from "../../shared/schemas/datasource.js"
import { queryOperation, querySchema, type WorkspaceQuery } from "../../shared/schemas/workspace-query.js"
import type { DatasourceSchema, FieldAnalysis } from "../../shared/schemas/datasource-metadata.js"
import type { Period } from "../../shared/schemas/time-range.js"
import { probeOutput } from "./contracts.js"
import { resolveQueryTable } from "./query-binding.js"
import { queryDialect } from "./dialects/sql.js"
import { effectiveAccess } from "./access-policy.js"
import { snapshot } from "./catalog-diff.js"
import { ServiceError } from "../errors.js"
import type { DatasourceService } from "./service.js"

export type InspectionMode = "distinct" | "extended"
export type InspectionTarget = {
    id: string
    engine: DatasourceEngine
    metadataRevision: number
    fileRevision?: number
    table: string
    field: string
}
type Failure = { status: "access_denied" | "unsupported" | "empty" | "too_many_values" | "timeout" | "scope_changed" | "unavailable" }
type Scalar = string | number | boolean
export type FieldValues = { status: "success"; values: Scalar[]; source?: "distinct_and_enum" } | Failure
type Sources = Pick<DatasourceService, "describe" | "isScopeCurrent" | "execute">
type Inspection = { schema: DatasourceSchema; signal: AbortSignal; analysis?: FieldAnalysis }

async function authorizedInspection<T>(sources: Sources, target: InspectionTarget, parent: AbortSignal,
    structure: string | undefined, inspect: (context: Inspection) => Promise<T>): Promise<T | Failure> {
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
        const analysis = schema.preferences.tables.find(t => t.name === table)?.columns.find(c => c.name === field)?.analysis
        // Local engines start separate bounded preflight and execution processes.
        const timeout = engine === "sqlite" || engine === "file" ? 10000 : 3000
        signal = AbortSignal.any([parent, AbortSignal.timeout(timeout)])
        signal.throwIfAborted()
        const result = await inspect({ schema, signal, analysis })
        signal.throwIfAborted()
        return current() ? result : { status: "scope_changed" }
    } catch (error) {
        parent.throwIfAborted()
        if (!current()) return { status: "scope_changed" }
        if (error instanceof ServiceError) {
            if (error.code === "forbidden" || error.code === "unauthorized") return { status: "access_denied" }
            if (error.code === "conflict" || error.code === "not_found") return { status: "scope_changed" }
            if (error.code === "invalid_input") return { status: "unsupported" }
        }
        return { status: signal.aborted ? "timeout" : "unavailable" }
    }
}

// Never accept a model-supplied query. The extra row detects overflow, including
// on sources where most rows happen to have the same value.
export async function inspectField(sources: Sources & Partial<Pick<DatasourceService, "canExtendInspection">>,
    target: InspectionTarget, parent: AbortSignal, structure?: string,
    mode: InspectionMode = "distinct", classification?: DictionaryClassification): Promise<FieldValues> {
    const { id, engine, table, field } = target
    return authorizedInspection<FieldValues>(sources, target, parent, structure, async ({ schema, signal, analysis }) => {
        const eligibility = dictionaryEligibility(analysis)
        const summary = schema.dictionaries?.find(d => d.table === table && d.field === field)
        if (summary?.disabled || eligibility === "excluded" || classification && dictionaryEligibility(classification) !== "recommended")
            return { status: "unsupported" }
        if (mode === "extended") {
            if (!sources.canExtendInspection?.(target)) return { status: "access_denied" }
            if (eligibility !== "recommended" && !classification && !summary?.count) return { status: "unsupported" }
        }
        const limit = dictionaryLimits[mode]
        const { quote } = queryDialect(engine)
        const sql = "SELECT DISTINCT " + quote(field) + " FROM " + quote(table) + " WHERE " + quote(field) + " IS NOT NULL"
        const query = querySchema.parse({ id: "inspection", datasourceId: id, operation: queryOperation, table,
            sql, fields: [field], limit: limit + 1 })
        const rows = await sources.execute(query, "rows", { prepared: { id, schema }, signal })
        if (rows.length > limit) return { status: "too_many_values" }
        const values: (string | number | boolean)[] = []
        for (const row of rows) {
            const value = row[field]
            if (value == null) continue
            if ((typeof value === "string" && value.length <= dictionaryLimits.valueLength && value.trim() && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) ||
                (typeof value === "number" && Number.isSafeInteger(value)) || typeof value === "boolean") values.push(value)
            else return { status: "unsupported" }
        }
        if (new Set(values.map(String)).size !== values.length) return { status: "unsupported" }
        // A filter can also offer declared enum choices absent from the current
        // records. They are values, subject to the same permission and limits.
        const choices = schema.tables.find(t => t.name === table)?.columns.find(c => c.name === field)?.enumValues
        if (choices?.length && values.length) {
            if (choices.length > limit) return { status: "too_many_values" }
            const seen = new Set(values.map(String))
            for (const choice of choices) {
                if (!choice.trim() || choice.length > dictionaryLimits.valueLength || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(choice)) return { status: "unsupported" }
                if (seen.has(choice)) continue
                if (values.length === limit) return { status: "too_many_values" }
                seen.add(choice)
                values.push(choice)
            }
            if (values.length > rows.length) return { status: "success", values, source: "distinct_and_enum" }
        }
        return values.length ? { status: "success", values } : { status: "empty" }
    })
}

export type ScriptInspectionMode = "sample" | "profile" | "statistics"
export type ScriptInspectionTarget = InspectionTarget & {
    scope?: { query: WorkspaceQuery; output: string; period?: Period }
    remaining?: number
}
export type ScriptFieldValues = Failure | {
    status: "success"
    complete: false
    values: Scalar[]
    profile: {
        examined: number; nulls: number; types: string[]
        minLength?: number; maxLength?: number; minimum?: number; maximum?: number
    }
}

// Limited evidence for private script generation only. The saved read is bound
// by the server to one direct output. No probe SQL or predicate comes from the model.
export async function inspectScriptField(sources: Sources & Partial<Pick<DatasourceService, "canSampleInspection">>,
    target: ScriptInspectionTarget, parent: AbortSignal, mode: ScriptInspectionMode): Promise<ScriptFieldValues> {
    const { id, table, field, engine, scope } = target
    return authorizedInspection<ScriptFieldValues>(sources, target, parent, undefined, async ({ schema, signal, analysis }) => {
        if (!sources.canSampleInspection?.(target)) return { status: "access_denied" }
        if (analysis?.sensitivity !== "normal") return { status: "unsupported" }
        const output = scope?.output ?? field
        const { quote } = queryDialect(engine)
        const limit = Math.min(scope?.query.limit ?? Infinity, dictionaryLimits.distinct, target.remaining ?? Infinity)
        if (!Number.isInteger(limit) || limit < 1) return { status: "too_many_values" }
        const query = scope ? { ...scope.query, limit } : querySchema.parse({
            id: "inspection", datasourceId: id, operation: queryOperation, table, fields: [field], limit,
            sql: "SELECT " + quote(field) + " FROM " + quote(table),
        })
        if (query.datasourceId !== id || query.table !== table || query.api || query.timeAxis) return { status: "unsupported" }
        const { dataset } = resolveQueryTable(query, schema.tables, engine, [], "", schema.preferences.access)
        const base = schema.tables.find(item => item.name === table)
        const origin = dataset?.origins.get(output)
        if (!dataset?.inspection || origin?.field !== field || origin.table !== table || !base ||
            output !== field && base.columns.some(c => c.name === output)) return { status: "unsupported" }
        const rows = await sources.execute(query, "rows", {
            prepared: { id, schema }, signal, [probeOutput]: output, period: scope?.period,
        })
        if (!sources.canSampleInspection(target)) return { status: "access_denied" }
        if (!rows.length) return { status: "empty" }
        if (rows.length > limit) return { status: "too_many_values" }
        const values = new Set<Scalar>()
        const lengths: number[] = []
        const numbers: number[] = []
        let nulls = 0
        for (const row of rows) {
            if (!Object.hasOwn(row, output) || Object.keys(row).length !== 1) return { status: "unsupported" }
            const value = row[output]
            if (value === null) { nulls++; continue }
            if (typeof value === "string") {
                if (/\p{Cs}/u.test(value)) return { status: "unsupported" }
                lengths.push(value.length)
            } else if (typeof value === "number") {
                if (!Number.isFinite(value) || Number.isInteger(value) && !Number.isSafeInteger(value)) return { status: "unsupported" }
                numbers.push(value)
            } else if (typeof value !== "boolean") return { status: "unsupported" }
            values.add(value)
        }
        const sample = mode === "sample" ? Array.from(values) : []
        if (Buffer.byteLength(JSON.stringify(sample)) > 8192) return { status: "too_many_values" }
        return {
            status: "success", complete: false, values: sample,
            profile: {
                examined: rows.length, nulls, types: [...new Set(Array.from(values, value => typeof value))],
                ...(lengths.length && { minLength: Math.min(...lengths), maxLength: Math.max(...lengths) }),
                ...(mode === "statistics" && numbers.length && { minimum: Math.min(...numbers), maximum: Math.max(...numbers) }),
            },
        }
    })
}
