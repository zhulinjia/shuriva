import { displayColumns } from "../../shared/display-plan/document.js"
import { compileDisplayPlan, DisplayPageBudget } from "../../shared/display-plan/evaluate.js"
import { getLookupMatchField } from "../../shared/file-lookup.js"
import { statisticFields } from "../../shared/schemas/workspace-blocks/statistic-labels.js"
import type { WorkspaceQueryRow } from "../../shared/schemas/workspace-results.js"
import type { VersionQueryRequest } from "../../shared/schemas/workspace-requests.js"
import { versionQueryPageSchema, versionQueryResultSchema, type VersionDisplay, type VersionDisplayColumn } from "../../shared/schemas/workspace-versions.js"
import type { WorkspaceControl, WorkspaceDocument, WorkspaceRuntimeParams } from "../../shared/schemas/workspace.js"
import { ServiceError } from "../errors.js"
import { versionLabel } from "./version-changes.js"
import { getWorkspaceComponentBinding } from "./runtime-validation.js"

export function assertVersionDisplay(document: WorkspaceDocument, negotiated: boolean) {
    if (!negotiated && displayColumns(document).size) {
        throw new ServiceError("conflict", "请刷新页面后使用支持显示规则的版本预览。", "workspace_history_unavailable")
    }
}

// Give the renderer only the presentation copy. The server resolves every read against the original snapshot.
export function versionLayout(source: WorkspaceDocument, negotiated = false) {
    const document = structuredClone(source)
    if (document.version === 2) delete document.sqlActions
    const columns: VersionDisplayColumn[] = []
    document.title = versionLabel(document.title)
    document.description = ""
    for (const component of document.components) {
        component.title = versionLabel(component.title)
        if (component.type === "placeholder") component.description = "此组件尚未接入。"
        if (component.type === "chart") {
            delete component.links
            if (component.analysis) {
                delete component.analysis.target
                delete component.analysis.warning
                delete component.analysis.comparison
            }
            if (component.appearance) {
                delete component.appearance.xTitle
                delete component.appearance.yTitle
                delete component.appearance.unit
            }
            for (const series of component.series ?? []) {
                if (series.label) series.label = versionLabel(series.label)
            }
            if (component.time?.range === "custom") {
                // Keep calendar formatting, but never send historical range literals to the renderer.
                component.time.range = "all"
                delete component.time.from
                delete component.time.to
            }
        }
    }
    let hasDefaults = false
    const filterCounts = document.queries.map(({ id, filters }) => ({ id, count: filters.length }))
    for (const query of document.queries) {
        query.filters = []
        delete query.having
        delete query.sql
    }
    for (const item of document.components) {
        if ((item.type !== "metric" && item.type !== "chart") || !item.fieldLabels) continue
        const query = document.queries.find((q) => q.id === item.queryId)
        const fields = query && statisticFields(item, query)
        item.fieldLabels = item.fieldLabels.filter(({ field }) => fields?.has(field))
        for (const entry of item.fieldLabels) entry.label = versionLabel(entry.label)
        if (!item.fieldLabels.length) delete item.fieldLabels
    }
    if (document.version === 2) {
        delete document.actions
        for (const component of document.components) {
            if (component.type === "placeholder") continue
            for (const control of component.pageFilters ?? []) {
                control.label = versionLabel(control.label)
                if (control.defaultValue !== undefined) hasDefaults = true
                delete control.defaultValue
            }
            if (component.type === "table" && component.recordView?.kind === "alert") delete component.recordView
            if ((component.type === "count" || component.type === "metric") && component.kpi) {
                if (component.kpi.openPanel) component.kpi = { openPanel: component.kpi.openPanel }
                else delete component.kpi
            }
            if (component.type === "detail") for (const section of component.sections ?? []) {
                section.title = versionLabel(section.title)
                for (const entry of section.fields) if (entry.label) entry.label = versionLabel(entry.label)
            }
            if (component.subview) component.subview.title = versionLabel(component.subview.title)
            if (component.panel) {
                component.panel.title = versionLabel(component.panel.title)
                if (component.panel.tab) component.panel.tab = versionLabel(component.panel.tab)
                delete component.panel.text
            }
            if (component.type === "count") delete component.filters
            if (component.type !== "table") continue
            delete component.form
            delete component.views
            // Keep the document shape without giving the renderer a usable relation fingerprint.
            if (component.rowsFrom) component.rowsFrom.mappingFingerprint = "_".repeat(43)
            for (const column of component.columns ?? []) {
                if (column.label) column.label = versionLabel(column.label)
                if (column.group) column.group = versionLabel(column.group)
                delete column.hint
                // Historical conditions and lookup literals must not become a second source of record values.
                delete column.dictionary
                delete column.rules
                if (column.displayPlan) {
                    columns.push({ componentId: component.id, field: column.field })
                    delete column.displayPlan
                }
            }
            if (component.columns) {
                component.columns = component.columns.filter((column) => Object.keys(column).some((key) => key !== "field"))
                if (!component.columns.length) delete component.columns
            }
            for (const control of component.controls ?? []) {
                control.label = versionLabel(control.label)
                if (control.defaultValue === undefined) continue
                hasDefaults = true
                delete control.defaultValue
            }
        }
    }
    return { document, hasDefaults, filterCounts, ...(negotiated || columns.length ? { displayColumns: columns } : {}) }
}

// Community's authenticated owner can preview the effects on authorized outputs only.
// Never compute on a probe row, a missing field or an unmatched lookup.
export function versionMarks(document: WorkspaceDocument, componentId: string, rows: WorkspaceQueryRow[]): VersionDisplay {
    if (document.version !== 2) return []
    const table = document.components.find((item) => item.id === componentId)
    if (table?.type !== "table") return []
    const query = document.queries.find((item) => item.id === table.queryId)
    const columns: VersionDisplay = []
    const budget = new DisplayPageBudget()
    const ordered = [...table.columns ?? []].sort((a, b) => a.field < b.field ? -1 : a.field === b.field ? 0 : 1)
    for (const { field, displayPlan } of ordered) {
        if (!displayPlan) continue
        if (!query?.fields.includes(field) || rows.some((row) => !Object.hasOwn(row, field))) {
            columns.push({ field, marks: rows.map(() => "unavailable") })
            continue
        }
        const match = query.lookup?.fields.some(({ as }) => as === field) ? getLookupMatchField(query.fields) : undefined
        const decisions = compileDisplayPlan(displayPlan).page(rows.map((row) => match && row[match] !== 1 ? undefined : row[field]), budget)
        columns.push({ field, marks: decisions.map((decision, index) => {
            if (match && rows[index]?.[match] === 0) return "inherit"
            if (decision.kind === "inherit") return "inherit"
            if (decision.kind === "error") return "unavailable"
            return decision.value === "-" ? "dash" : "custom"
        }) })
    }
    return columns
}

export function versionResult(
    document: WorkspaceDocument, { revision, targetRevision, componentId }: VersionQueryRequest, readId: string,
    result: { rows: WorkspaceQueryRow[]; hasMore?: boolean },
) {
    const columns = versionMarks(document, componentId, result.rows)
    const versionDisplay = { readId, revision, targetRevision, componentId, columns }
    const schema = result.hasMore === undefined ? versionQueryResultSchema : versionQueryPageSchema
    return schema.parse({ ...result, versionDisplay })
}

function applyDefaults(controls: WorkspaceControl[] | undefined, values: WorkspaceRuntimeParams["controls"]) {
    const defaults = controls?.flatMap((item) => item.defaultValue === undefined ? [] : [[item.id, item.defaultValue] as const])
    return defaults?.length ? { ...Object.fromEntries(defaults), ...values } : values
}

export function versionParams(document: WorkspaceDocument, componentId: string, params: WorkspaceRuntimeParams = {}): WorkspaceRuntimeParams {
    const { component, controls, parent } = getWorkspaceComponentBinding(document, componentId)
    if (component.type === "chart" && component.time?.range === "custom") {
        const { from, to, unit } = component.time
        return { ...params, controls: applyDefaults(controls, params.controls), chart: { from, to, unit } }
    }
    return {
        ...params,
        controls: applyDefaults(controls, params.controls),
        parent: params.parent && { ...params.parent, controls: applyDefaults(parent?.controls, params.parent.controls) },
    }
}
