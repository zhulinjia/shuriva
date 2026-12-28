import { isDeepStrictEqual } from "node:util"
import { autoAllowsAiValues } from "../../shared/datasource-metadata.js"
import type { DatasourcePreferences } from "../../shared/schemas/datasource-metadata.js"
import { ServiceError } from "../errors.js"

// Analysis is written by the description service. The editor may only retain it,
// set a user override or explicitly restore automatic access from the saved analysis.
export function checkValuePolicy(before: DatasourcePreferences, after: DatasourcePreferences) {
    const notes = new Map(before.tables.map(t => [t.name, new Map(t.columns.map(c => [c.name, c.analysis]))]))
    for (const table of after.tables) {
        const original = notes.get(table.name)
        for (const field of table.columns) {
            if (!isDeepStrictEqual(original?.get(field.name), field.analysis)) {
                throw new ServiceError("invalid_input", "请通过 AI 补全说明更新字段分析。")
            }
        }
    }
    for (const table of before.tables) {
        if (!table.columns.some(c => c.analysis)) continue
        const kept = new Set(after.tables.find(t => t.name === table.name)?.columns.map(c => c.name))
        if (table.columns.some(c => c.analysis && !kept.has(c.name)))
            throw new ServiceError("invalid_input", "请保留已有字段分析。")
    }
    const access = new Map(before.access.tables.map(t => [t.name, new Map(t.columns.map(c => [c.name, c]))]))
    for (const table of after.access.tables) {
        const prior = access.get(table.name)
        for (const field of table.columns) {
            if (field.permissionOrigin === "user") continue
            const analysis = notes.get(table.name)?.get(field.name)
            if (field.allowAiValues !== autoAllowsAiValues(analysis) || (field.allowAiValues && !prior?.has(field.name)))
                throw new ServiceError("invalid_input", "自动取值权限须与已保存的字段分析一致。如需调整，请手动设置权限。")
        }
    }
}
