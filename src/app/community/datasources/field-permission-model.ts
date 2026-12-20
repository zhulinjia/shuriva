import { aiFieldSelection } from "@shared/datasource-metadata"
import { canAggregate, canRead, hasAccessPolicy, overridesDefault, presetFields, resolveField, tablePolicy,
    type FieldAccess, type FieldDefault, type SourceAccess, type TableAccess } from "@shared/schemas/source-access"
import type { DatasourceColumn, DatasourcePreferences, DatasourceTable } from "@shared/schemas/datasource-metadata"

export const presets = {
    standard: "标准访问", hidden: "默认隐藏", aggregate: "仅可统计", partial: "脱敏显示", full: "全部遮盖", blocked: "禁止访问",
}
export type Mode = FieldDefault | "inherit" | "custom"

export function fieldMode(field?: FieldAccess): Mode {
    if (!field || !overridesDefault(field)) return "inherit"
    if (field.visible === false) return "blocked"
    if (field.read === false) return field.aggregate && !field.mask && field.script === false ? "aggregate" : "custom"
    if (field.filter === false || field.sort === false || field.aggregate === false || field.export === false ||
        field.script === false || field.write === false) return "custom"
    if (field.mask) return field.defaultVisible === false ? "custom" : field.mask
    return field.defaultVisible === false ? "hidden" : "standard"
}

// Switching access does not revoke an AI exclusion or a separate veto on write requests.
export function chooseMode(name: string, mode: Exclude<Mode, "custom">, previous?: FieldAccess): FieldAccess | undefined {
    const independent = { ...(previous?.ai !== undefined && { ai: previous.ai }), ...(previous?.write === false && { write: false }) }
    if (mode === "inherit") return Object.keys(independent).length ? { name, ...independent } : undefined
    return { name, read: mode !== "blocked", ...presetFields(mode), ...independent }
}

export function changeTable(access: SourceAccess | undefined, name: string, patch: Partial<TableAccess>): SourceAccess {
    const tables = access?.tables ?? []
    const index = tables.findIndex(t => t.name === name)
    const next = { ...tables[index], ...patch, name }
    for (const key of Object.keys(patch) as (keyof TableAccess)[]) {
        if (next[key] === undefined) delete next[key]
    }
    return { ...access, tables: index < 0 ? [...tables, next] : tables.with(index, next) }
}

export function changeFields(access: SourceAccess | undefined, table: string, changes: Map<string, FieldAccess | undefined>) {
    const rule = access?.tables.find(t => t.name === table)
    const columns = new Map(rule?.columns?.map(column => [column.name, column]))
    for (const [name, value] of changes) {
        if (value) columns.set(name, value)
        else columns.delete(name)
    }
    if (!columns.size && !rule?.columns?.length) return access
    return changeTable(access, table, { columns: columns.size ? [...columns.values()] : undefined })
}

// An empty rule can activate restrictions on unrelated views. Only discard shells
// created during this edit, never ones present in the saved access policy.
export function removeDraftShells(original: SourceAccess | undefined, next: SourceAccess | undefined) {
    if (!next || next === original) return next
    const persisted = new Set(original?.tables.map(t => t.name))
    const tables = next.tables.filter(t => persisted.has(t.name) ||
        Object.entries(t).some(([key, value]) => key !== "name" && value !== undefined))
    if (!tables.length && !next.fieldDefault && !next.tableDefault && next.exportDefault !== false && !original) return undefined
    return tables.length === next.tables.length ? next : { ...next, tables }
}

// In selected mode the allow-list controls new columns as well. A historical per-field
// veto is lifted only when this particular field is explicitly enabled.
export function changeFieldAi(value: DatasourcePreferences, table: string, names: string[], allow: boolean) {
    const { aiScope } = value
    const rule = value.access?.tables.find(t => t.name === table)
    const fields = new Map(rule?.columns?.map(field => [field.name, field]))
    const changes = new Map<string, FieldAccess | undefined>()
    const selected = new Set(aiScope.tables.find(t => t.name === table)?.columns)
    const excluded = new Set(aiScope.excluded?.find(t => t.name === table)?.columns)
    for (const name of names) {
        const field = fields.get(name)
        if (aiScope.mode === "selected") {
            if (allow) selected.add(name)
            else selected.delete(name)
        }
        if (allow) excluded.delete(name)
        else if (aiScope.mode === "all") excluded.add(name)
        if (allow && field?.ai === false) {
            const updated = { ...field }
            delete updated.ai
            changes.set(name, Object.keys(updated).length > 1 ? updated : undefined)
        }
    }
    const tables = aiScope.mode === "selected" ? [
        ...aiScope.tables.filter(t => t.name !== table),
        ...(selected.size ? [{ name: table, columns: [...selected] }] : []),
    ] : aiScope.tables
    const exceptions = [...(aiScope.excluded ?? []).filter(t => t.name !== table),
        ...(excluded.size ? [{ name: table, columns: [...excluded] }] : [])]
    return { ...value, aiScope: { ...aiScope, tables, excluded: exceptions.length ? exceptions : undefined },
        ...(changes.size && { access: changeFields(value.access, table, changes) }) }
}

export function fieldContext(table: DatasourceTable, preferences: Pick<DatasourcePreferences, "access" | "aiScope">, stale: boolean) {
    const { access, aiScope } = preferences
    const selected = aiFieldSelection(aiScope)
    const rule = tablePolicy(access, table.name)
    const columns = new Map(rule?.columns?.map(c => [c.name, c]))
    const configured = hasAccessPolicy(access)
    const tableAi = rule?.ai !== false && !aiScope.excludedTables?.includes(table.name)
    const available = !stale && canRead(rule) && (!configured || (!table.partitioned &&
        (table.kind === "table" || (table.kind === "view" && rule?.read === true))))
    function inspect(column: DatasourceColumn) {
        const raw = columns.get(column.name)
        const field = resolveField(rule?.fieldDefault, column.name, raw)
        const usable = available && (!configured || !column.generated || field?.read === true)
        const readable = usable && canRead(rule, field)
        const aggregate = usable && canAggregate(rule, field)
        const aiEligible = tableAi && (readable || aggregate)
        const ai = aiEligible && field?.ai !== false && selected(table.name, column.name)
        return { field, readable, aggregate, aiEligible, ai }
    }
    const excluded = new Set(aiScope.excluded?.find(t => t.name === table.name)?.columns)
    return { rule, columns, inspect, available, configured, excluded, tableAi }
}

export type FieldContext = ReturnType<typeof fieldContext>

export function capabilities(rule: TableAccess | undefined, field?: FieldAccess) {
    const read = canRead(rule, field)
    const raw = read && !field?.mask
    const aggregate = canAggregate(rule, field)
    return {
        明细: raw, 部分脱敏: read && field?.mask === "partial", 全部遮盖: read && field?.mask === "full",
        默认显示: read && field?.defaultVisible !== false,
        筛选: raw && field?.filter !== false, 排序: raw && field?.sort !== false, 统计: aggregate,
        导出: raw && field?.export !== false && rule?.export !== false,
        脚本: (raw || aggregate) && field?.script !== false,
        申请写入: raw && field?.write !== false && (rule?.insert !== false || rule?.update !== false),
    }
}

export function addedPermissions(before: FieldAccess | undefined, after: FieldAccess | undefined) {
    const prior = capabilities(undefined, before)
    // A more restrictive mask never adds access to a previously readable value.
    prior.部分脱敏 ||= prior.明细
    prior.全部遮盖 ||= prior.部分脱敏
    return Object.entries(capabilities(undefined, after)).filter(([key, allowed]) =>
        allowed && !prior[key as keyof typeof prior]).map(([key]) => key)
}

export const operations = [["insert", "新增"], ["update", "更新"], ["delete", "删除"]] as const

export function writeSummary(rule?: TableAccess) {
    const count = operations.filter(([key]) => rule?.[key] !== false).length
    return !count ? "禁止写入" : count === operations.length ? "写入需授权" : "部分写入可申请"
}
