import { getWorkspacePrimaryKey } from "../../../../shared/datasource-metadata.js"
import { textOrNumericType } from "../../../../shared/field-types.js"
import type { DatasourceSchema } from "../../../../shared/schemas/datasource-metadata.js"
import type { WorkspaceDocument, WorkspaceQuery } from "../../../../shared/schemas/workspace.js"
import { sectionsSchema } from "../../../../shared/schemas/workspace-blocks/statistics.js"
import { valueFormatSchema } from "../../../../shared/schemas/workspace-blocks/value-format.js"
import { fieldContext } from "../datasources/field-permission-model.js"

type Component = WorkspaceDocument["components"][number]
export type Detail = Extract<Component, { type: "detail" }>
type Section = NonNullable<Detail["sections"]>[number]
export type Entry = Section["fields"][number] & { group: string }

export function detailIdentity(schema: DatasourceSchema, query: WorkspaceQuery) {
    const table = schema.tables.find(t => t.name === query.table)
    const key = table && getWorkspacePrimaryKey(table)
    if (schema.warnings.length || !table || !key || !(["integer", "text"] as const).some(kind => kind === textOrNumericType(key.type)) || !query.fields.includes(key.name)) return
    const access = fieldContext(table, schema.preferences, false).inspect(key)
    if (access.readable) return key.name
}

export function detailEntries(item: Extract<Component, { type: "detail" | "table" }>, query: WorkspaceQuery): Entry[] {
    const groups = item.type === "detail" ? item.sections ?? [] : []
    const entries = groups.flatMap(section => section.fields.map(field => ({ ...field, group: section.title })))
    const seen = new Set(entries.map(entry => entry.field))
    for (const field of query.fields) {
        if (seen.has(field)) continue
        const column = item.type === "table" ? item.columns?.find(c => c.field === field) : undefined
        const { format, scale, precision, currency, timeZone } = column ?? {}
        const display = valueFormatSchema.safeParse({ format, scale, precision, currency, timeZone })
        entries.push({ field, label: column?.label, group: column?.group || "基本信息", format: display.data })
    }
    return entries
}

export function detailSections(entries: Entry[]) {
    const groups = new Map<string, Section>()
    for (const { group, field, label, format } of entries) {
        const title = group.trim() || "基本信息"
        const section = groups.get(title) ?? { title, fields: [] }
        section.fields.push({ field, label: label?.trim() || undefined, format })
        groups.set(title, section)
    }
    return sectionsSchema.safeParse([...groups.values()])
}
