import {
    dictionaryMappingSchema, type DictionaryMapping, type DictionaryRequest,
    type DictionarySummary, type SourceDictionary,
} from "../../shared/schemas/source-dictionary.js"
import type { DatasourceColumn, DatasourceSchema, DatasourceTable } from "../../shared/schemas/datasource-metadata.js"
import { fieldPolicy, tablePolicy } from "../../shared/schemas/source-access.js"
import { ServiceError } from "../errors.js"
import type { Storage } from "../storage.js"
import type { Datasource } from "./contracts.js"
import type { InspectionTarget } from "./inspect-field.js"
import { dictionaryEligibility, dictionaryReuse, type DictionaryAssessment } from "./dictionary-policy.js"
import { restricted } from "./access-policy.js"
import { storedDictionarySchema, type StoredDictionary as Stored } from "./schemas/source-dictionary.js"
import { readExtendedFields } from "./schemas/inspection-policy.js"
import { dictionaryLimits } from "../../shared/dictionary-limits.js"

type Change = NonNullable<DictionaryRequest["change"]>
const prefix = (id: string) => "source-dictionary:" + id + ":"
const conflict = () => new ServiceError("conflict", "字段或显示设置已变化，请刷新后重试。")
const invalid = () => new ServiceError("invalid_input", "请核对字段的取值、显示名称和颜色。")

function visible({ generated: _generated, ...current }: Stored): SourceDictionary {
    return current
}

function applyChange(current: Stored, change: Change) {
    const { action, value, label, color } = change
    if (action === "disable" || action === "enable") {
        current.disabled = action === "disable"
        return
    }
    if (action === "reset") {
        if (value === undefined) {
            current.disabled = false
            current.entries = [...current.generated]
            current.removed = []
            return
        }
        const original = current.generated.find(entry => entry.value === value)
        if (!original) throw invalid()
        current.removed = current.removed.filter(v => v !== value)
        const index = current.entries.findIndex(entry => entry.value === value)
        if (index < 0) current.entries.push(original)
        else current.entries[index] = original
        return
    }
    const entry = current.entries.find(item => item.value === value)
    if (!entry) throw invalid()
    if (action === "remove") {
        current.entries = current.entries.filter(item => item !== entry)
        current.removed.push(entry.value)
        return
    }
    if (label !== undefined) {
        entry.label = label
        entry.manualLabel = true
    }
    if (color !== undefined) {
        if (color === null) delete entry.color
        else entry.color = color
        entry.manualColor = true
    }
}

// The settings key has no raw table/column names or values. The sealed payload also
// contains its binding, so swapping ciphertext between fields cannot transfer a mapping.
export class SourceDictionaries {
    constructor(private readonly storage: Pick<Storage, "db" | "open" | "seal" | "fingerprint">,
        readonly canExtendInspection = readExtendedFields()) {}

    private binding(source: Datasource, fileRevision: number | undefined, table: DatasourceTable, column: DatasourceColumn) {
        // Rotating a password, editing a note, or adding enum choices keeps the field's identity.
        const endpoint = source.engine === "sqlite" ? source.config.path : source.engine === "file" ? fileRevision :
            [source.config.host, source.config.port, source.config.database, source.config.user,
                source.engine === "postgresql" ? source.config.schema : undefined]
        return this.storage.fingerprint(JSON.stringify(["source-dictionary", source.id, source.engine, endpoint,
            table.name, table.kind, column.name, column.type, column.unsigned, column.precision, column.scale]))
    }

    private load(id: string, binding: string): Stored {
        const row = this.storage.db.prepare<[string], { value: string }>(
            "SELECT value FROM settings WHERE key = ?",
        ).get(prefix(id) + binding)
        if (!row) return { revision: 0, binding, entries: [], generated: [], removed: [], disabled: false }
        try {
            const stored = storedDictionarySchema.parse(this.storage.open(row.value))
            if (stored.binding === binding) return stored
        } catch { /* Never return a decryption error or validation payload to a caller. */ }
        throw new ServiceError("conflict", "无法核对字段显示设置，已停止读取和更新。")
    }

    private resolve(source: Datasource, schema: DatasourceSchema, request: DictionaryRequest, ai?: InspectionTarget) {
        const grant = fieldPolicy(tablePolicy(schema.preferences.access, request.table), request.field)
        if (!grant || (ai && (!grant.allowAiValues || ai.engine !== source.engine || ai.id !== source.id))) restricted()
        const table = schema.tables.find(t => t.name === request.table)
        const column = table?.columns.find(c => c.name === request.field)
        if (!table || !column) restricted()
        if (request.metadataRevision !== schema.preferences.revision || request.fileRevision !== schema.fileRevision) throw conflict()
        return this.load(source.id, this.binding(source, schema.fileRevision, table, column))
    }

    private save(id: string, current: Stored) {
        current.revision++
        const result = storedDictionarySchema.safeParse(current)
        if (!result.success) throw invalid()
        this.storage.db.prepare("INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
            .run(prefix(id) + current.binding, this.storage.seal(result.data))
        return visible(result.data)
    }

    // The service holds the catalog write transaction across permission, version and write checks.
    manage(source: Datasource, schema: DatasourceSchema, request: DictionaryRequest) {
        const current = this.resolve(source, schema, request)
        const { change } = request
        if (!change) return visible(current)
        if (current.revision !== change.revision || current.binding !== change.binding) throw conflict()
        applyChange(current, change)
        return this.save(source.id, current)
    }

    read(source: Datasource, schema: DatasourceSchema, target: InspectionTarget) {
        return visible(this.resolve(source, schema, target, target))
    }

    isCurrent(id: string, expected: SourceDictionary) {
        return this.load(id, expected.binding).revision === expected.revision
    }

    merge(source: Datasource, schema: DatasourceSchema, target: InspectionTarget, expected: SourceDictionary,
        additions: DictionaryMapping[], assessment?: DictionaryAssessment) {
        const current = this.resolve(source, schema, target, target)
        const notes = schema.preferences.tables.find(table => table.name === target.table)
        const eligibility = dictionaryEligibility(notes?.columns.find(c => c.name === target.field)?.analysis)
        if (eligibility === "excluded") restricted()
        if (current.revision !== expected.revision || current.binding !== expected.binding) throw conflict()
        if (current.disabled) return visible(current)
        if (eligibility === "classify" && !current.generated.length && (!assessment ||
            assessment.binding !== current.binding || assessment.metadataRevision !== target.metadataRevision ||
            dictionaryEligibility(assessment.classification) !== "recommended")) restricted()
        if (additions.length > (this.canExtendInspection(target) ? dictionaryLimits.extended : dictionaryLimits.distinct)) throw invalid()
        const known = new Map(current.generated.map(({ value }) => [String(value), value]))
        const incoming = new Set<string>()
        const count = current.entries.length
        let repaired = false
        for (const item of additions) {
            const mapping = dictionaryMappingSchema.safeParse(item)
            if (!mapping.success) throw invalid()
            const key = String(mapping.data.value)
            if (incoming.has(key)) throw invalid()
            incoming.add(key)
            // Workspace filters key by string. Never coerce a type change into a match.
            if (known.has(key)) {
                if (known.get(key) !== mapping.data.value) throw invalid()
                const row = current.entries.find(entry => entry.value === mapping.data.value)
                const tone = mapping.data.color
                if (!row || !tone || row.manualColor || current.entries.some(other => other.color === tone)) continue
                if (row.color && !current.entries.some(other => other !== row && other.color === row.color)) continue
                // Preserve names (including manual overrides) and unique colors.
                // The original generated entry is also used by "restore automatic".
                row.color = tone
                current.generated.find(entry => entry.value === row.value)!.color = tone
                repaired = true
                continue
            }
            current.generated.push(mapping.data)
            current.entries.push(mapping.data)
        }
        return !repaired && current.entries.length === count ? visible(current) : this.save(source.id, current)
    }

    summaries(source: Datasource, schema: DatasourceSchema) {
        const start = prefix(source.id)
        const keys = this.storage.db.prepare<[string, string], { key: string }>(
            "SELECT key FROM settings WHERE key >= ? AND key < ?",
        ).all(start, start + "g")
        if (!keys.length) return
        const known = new Set(keys.map(row => row.key.slice(start.length)))
        const result: DictionarySummary[] = []
        for (const table of schema.tables) {
            const permitted = tablePolicy(schema.preferences.access, table.name)
            if (!permitted) continue
            const fields = new Set(permitted.columns.map(c => c.name))
            for (const column of table.columns) {
                if (!fields.has(column.name)) continue
                const binding = this.binding(source, schema.fileRevision, table, column)
                if (!known.has(binding)) continue
                const stored = this.load(source.id, binding)
                const reuse = fieldPolicy(permitted, column.name)?.allowAiValues && dictionaryReuse(stored, column.enumValues)
                result.push({ table: table.name, field: column.name, count: stored.entries.length, disabled: stored.disabled,
                    ...(reuse && { reuse }) })
            }
        }
        return result
    }

    remove(id: string) {
        const start = prefix(id)
        this.storage.db.prepare("DELETE FROM settings WHERE key >= ? AND key < ?").run(start, start + "g")
    }
}
