import type { BusinessRule } from "../../../../shared/schemas/source-semantics.js"
import type { DatasourceSchema } from "../../../../shared/schemas/datasource-metadata.js"
import { fieldContext } from "../datasources/field-permission-model.js"
import { isPlainRowsQuery, type WorkspaceDocument, type WorkspaceQuery } from "../../../../shared/schemas/workspace.js"
import type { WorkspaceTableColumn } from "../../../../shared/schemas/workspace-blocks/table.js"
import type { ValueFormat } from "../../../../shared/schemas/workspace-blocks/value-format.js"

type Table = Extract<WorkspaceDocument["components"][number], { type: "table" }>

export function displayName(rule: BusinessRule) {
    const unit = rule.displayScale ? "元" : rule.unit
    const suffix = unit ? "（" + unit + "）" : ""
    return rule.label.slice(0, 115 - suffix.length) + suffix
}

export function metricDisplay(rule: BusinessRule): ValueFormat | undefined {
    if (rule.displayScale) return { format: "number", scale: rule.displayScale }
}

function displayColumn(rule: BusinessRule, field: string): WorkspaceTableColumn | undefined {
    const label = displayName(rule)
    if (rule.dictionary?.length) return { field, label, format: "dictionary", dictionary: rule.dictionary }
    if (rule.timeZone) {
        if (rule.timeZone !== "Asia/Shanghai" && rule.timeZone !== "UTC") return
        return { field, label, format: "datetime", timeZone: rule.timeZone }
    }
    return { field, label, ...metricDisplay(rule) }
}

function customDisplay(column?: WorkspaceTableColumn) {
    if (!column) return false
    const { displayPlan, format, scale, precision, currency, dictionary, timeZone } = column
    return !!(displayPlan || format || scale || currency || dictionary || timeZone || precision !== undefined)
}

// Materialize only selected display settings. Source predicates and unrelated fields never enter the document.
export function displayChoices(source: string, schema: DatasourceSchema, query: WorkspaceQuery, block: Table) {
    const { preferences, tables } = schema
    const table = tables.find(t => t.name === query.table)
    if (schema.warnings.length || !table || source !== query.datasourceId || query.id !== block.queryId ||
        !isPlainRowsQuery(query) || block.form?.standalone) return []
    const context = fieldContext(table, preferences, false)
    return (preferences.semantics ?? []).flatMap(rule => {
        const field = rule.field
        if (!field || rule.metric || rule.status !== "confirmed" || rule.table !== table.name ||
            rule.fingerprint !== table.fingerprint || !query.fields.includes(field)) return []
        const original = table.columns.find(c => c.name === field)
        if (!original) return []
        const access = context.inspect(original)
        if (!access.readable || access.field?.mask) return []
        const old = block.columns?.find(c => c.field === field)
        if (customDisplay(old) || block.transforms?.some(t => t.target === field)) return []
        const settings = displayColumn(rule, field)
        if (!settings) return []
        const column = { ...old, ...settings, label: old?.label ?? settings.label }
        if (old?.label && !settings.format) return []
        const detail = rule.displayScale === "cents" ? "分转元" : rule.displayScale === "wan" ? "元转万元" :
            settings.dictionary?.length ? "字典 · " + settings.dictionary.length + " 项" : settings.timeZone ?? "表头"
        return [{ id: rule.id, column, detail }]
    })
}

export function metricSourceAvailable(schema: DatasourceSchema, rule: BusinessRule) {
    const table = schema.tables.find(t => t.name === rule.table && t.fingerprint === rule.fingerprint)
    if (!rule.metric || !table || table.api || schema.warnings.length) return false
    const context = fieldContext(table, schema.preferences, false)
    const names = [rule.field, rule.metric.timeField, ...rule.metric.filters.map(f => f.field)]
    return names.every(name => {
        if (!name) return true
        const field = table.columns.find(c => c.name === name)
        return field && context.inspect(field).ai
    })
}
