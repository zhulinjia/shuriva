import { isDeepStrictEqual } from "node:util"
import type { WorkspaceDocument, WorkspaceTableColumn } from "../../shared/schemas/workspace.js"

// Find complete identifiers and maximal labels, so "name" cannot identify
// "username" and a short caption cannot claim part of a longer caption.
export function mentionedColumns(text: string, fields: string[], columns: WorkspaceTableColumn[] = []) {
    const labels = new Map(columns.map(({ field, label }) => [field, label]))
    return mentionedTargets(text, fields.map((id) => ({ id, aliases: [id, labels.get(id)] })))
}

export function matchesNamedTable(text: string, document: WorkspaceDocument, id: string) {
    const tables = document.components.filter((component) => component.type === "table")
    const named = mentionedTargets(text, tables.map((table) => ({ id: table.id, aliases: [table.title] })))
    return !named.size || (named.size === 1 && named.has(id))
}

function mentionedTargets(text: string, targets: { id: string; aliases: (string | undefined)[] }[]) {
    const names = new Map<string, Set<string>>()
    for (const { id, aliases } of targets) for (const name of aliases) {
        if (!name) continue
        const key = name.toLowerCase()
        names.set(key, (names.get(key) ?? new Set<string>()).add(id))
    }
    const context = text.toLowerCase()
    const mentioned = new Set<string>()
    for (let i = 0; i < context.length; i++) {
        let longest = 0
        let match: Set<string> | undefined
        for (const [name, ids] of names) {
            if (name.length <= longest || !context.startsWith(name, i)) continue
            if ((/^\w/.test(name) && /\w/.test(context[i - 1] ?? "")) ||
                (/\w$/.test(name) && /\w/.test(context[i + name.length] ?? ""))) continue
            longest = name.length
            match = ids
        }
        if (match) for (const field of match) mentioned.add(field)
        if (longest) i += longest - 1
    }
    return mentioned
}

const tones = { gray: "灰", blue: "蓝", green: "绿", red: "红", orange: "橙", gold: "金", purple: "紫" }

// Automatic style confirmation requires one named column and an independently
// identifiable cell color and condition. Richer proposals use the existing review.
export function confirmsStyle(before: WorkspaceDocument, after: WorkspaceDocument, id: string, text: string) {
    if (before.version !== 2 || after.version !== 2 ||
        /别|不|勿|避免|禁止|替换|改文字|显示为|显示成|隐藏|移除|删掉|占位|\b(not|without|replace|hide|never)\b/i.test(text)) return false
    const left = before.components.find((item) => item.id === id)
    const right = after.components.find((item) => item.id === id)
    if (left?.type !== "table" || right?.type !== "table") return false
    const query = before.queries.find((q) => q.id === left.queryId)
    if (!query) return false
    const changed = right.columns?.filter((column) =>
        !isDeepStrictEqual(column.rules, left.columns?.find((item) => item.field === column.field)?.rules))
    const target = changed?.[0]
    if (changed?.length !== 1 || !target || target.rules?.length !== 1) return false
    const rule = target.rules[0]!
    const test = rule.when[0]!
    if (rule.bold || rule.icon || rule.scope === "row" || rule.when.length !== 1 ||
        (test.field && test.field !== target.field) || typeof test.value !== "string" || !test.value || !text.includes(test.value)) return false
    const matches = [...text.matchAll(/(包含|含有|含|等于|为)\s*(?:“([^”]+)”|「([^」]+)」|"([^"]+)"|([^，。；,\s]+?))(?=\s*(?:的|时|标|用|变|改))/gu)]
    if (matches.length !== 1) return false
    const [, operator, quoted, corner, double, plain] = matches[0]!
    if ((quoted ?? corner ?? double ?? plain) !== test.value) return false
    if (test.operator !== (operator === "等于" || operator === "为" ? "eq" : "contains")) return false
    const request = text.replace(matches[0]![0], " ")
    if (!matchesNamedTable(request, before, id)) return false
    const named = mentionedColumns(request, query.fields, left.columns)
    if (named.size !== 1 || !named.has(target.field)) return false
    const colors = [...request.matchAll(/(?:标|用|为|成|变)([灰蓝绿红橙金紫])|([灰蓝绿红橙金紫])色/g)].map((m) => m[1] ?? m[2])
    if (colors.length !== 1 || colors[0] !== tones[rule.color]) return false
    const strip = (table: typeof left) => {
        const copy = structuredClone(table)
        const column = copy.columns?.find((item) => item.field === target.field)
        if (column) delete column.rules
        copy.columns = copy.columns?.filter((item) => Object.keys(item).some((k) => k !== "field"))
        if (!copy.columns?.length) delete copy.columns
        return copy
    }
    return isDeepStrictEqual(strip(left), strip(right))
}
