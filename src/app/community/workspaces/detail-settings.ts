import { getWorkspacePrimaryKey } from "../../../../shared/datasource-metadata.js"
import { textOrNumericType } from "../../../../shared/field-types.js"
import type { DatasourceSchema } from "../../../../shared/schemas/datasource-metadata.js"
import type { WorkspaceDocument, WorkspaceQuery } from "../../../../shared/schemas/workspace.js"
import { sectionsSchema } from "../../../../shared/schemas/workspace-blocks/statistics.js"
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
    if (groups.length) return entries
    for (const field of query.fields) {
        const column = item.type === "table" ? item.columns?.find(c => c.field === field) : undefined
        entries.push({ field, label: column?.label, group: column?.group || "基本信息" })
    }
    return entries
}

export function detailSections(entries: Entry[]) {
    const groups = new Map<string, Section>()
    for (const { group, field, label } of entries) {
        const title = group.trim() || "基本信息"
        const section = groups.get(title) ?? { title, fields: [] }
        section.fields.push({ field, label: label?.trim() || undefined })
        groups.set(title, section)
    }
    return sectionsSchema.safeParse([...groups.values()])
}
