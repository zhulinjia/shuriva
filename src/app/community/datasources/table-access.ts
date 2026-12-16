import { canRead, type TableAccess, type TableDefault } from "@shared/schemas/source-access"
import type { DatasourcePreferences } from "@shared/schemas/datasource-metadata"
import { changeTable, operations } from "./field-permission-model"

export const tableLabels = {
    inherit: "默认访问", query: "仅查询", request: "可申请写入", blocked: "禁止访问", custom: "自定义",
}
export type TableMode = TableDefault | "inherit"

export function tableMode(rule?: TableAccess) {
    if (!rule) return "inherit"
    if (!canRead(rule)) return "blocked"
    const flags = operations.map(([key]) => rule[key])
    if (rule.read === undefined && flags.every(value => value === undefined)) return "inherit"
    if (rule.read && flags.every(value => value === false)) return "query"
    if (rule.read && flags.every(value => value === true)) return "request"
    return "custom"
}

export function changeMode(mode: TableMode): Partial<TableAccess> {
    // Pausing does not discard any previous restrictions, including operation-specific vetoes.
    if (mode === "blocked") return { read: false }
    const write = mode === "inherit" ? undefined : mode === "request"
    return { visible: undefined, read: mode === "inherit" ? undefined : true, insert: write, update: write, delete: write }
}

export function changeTableAi(previous: DatasourcePreferences, name: string, allow: boolean) {
    const { aiScope, access } = previous
    const excluded = new Set(aiScope.excludedTables)
    if (allow) excluded.delete(name)
    else excluded.add(name)
    const veto = access?.tables.find(t => t.name === name)?.ai === false
    return {
        ...previous,
        aiScope: { ...aiScope, excludedTables: excluded.size ? [...excluded] : undefined },
        access: allow && veto ? changeTable(access, name, { ai: undefined }) : access,
    }
}
