import { isDeepStrictEqual } from "node:util"
import { randomUUID } from "node:crypto"
import type { WorkspaceDocument, WorkspaceQuery } from "../../shared/schemas/workspace.js"

type Value = WorkspaceQuery["filters"][number]["value"]
type ProtectedValue = { binding: string; value: Value; field: string; kind: string; owner: string }
const PREFIX = "__SHURIVA_FILTER_"

// Row filters, aggregate thresholds, card filters and control defaults have distinct token namespaces.
function mapValues(document: WorkspaceDocument, convert: (value: Value, binding: string, field: string, kind: string, owner: string) => Value): WorkspaceDocument {
    const queryMap = new Map(document.queries.map((query) => [query.id, query]))
    const binding = (query: WorkspaceQuery, field: string, ...parts: string[]) => {
        const linked = query.lookup?.fields.find(({ as }) => as === field)
        return JSON.stringify([query.id, query.datasourceId, query.table, field,
            ...(linked ? [query.lookup!.relationId, linked.field] : []), ...parts])
    }
    const queries = document.queries.map((query) => ({
        ...query,
        ...(query.sql && { sql: String(convert(query.sql, binding(query, "", "sql", ...query.fields), "", "sql", query.id)) }),
        ...(query.having && {
            having: query.having.map((filter) => {
                const aggregate = query.aggregates?.find(({ as }) => as === filter.field)
                // An identical alias can point at a different input after a relation or projection edit.
                const dependencies = new Set([aggregate?.field, query.timeBucket?.field, ...(query.groupBy ?? [])])
                const linked = query.lookup?.fields.filter(({ as }) => dependencies.has(as))
                    .sort((a, b) => a.as < b.as ? -1 : a.as > b.as ? 1 : 0)
                const definition = JSON.stringify([aggregate, query.groupBy, query.timeBucket,
                    linked?.length ? [query.lookup?.relationId, linked] : null])
                return {
                    ...filter,
                    value: convert(filter.value, binding(query, filter.field, "having", definition, filter.operator), filter.field, "having", query.id),
                }
            }),
        }),
        filters: query.filters.map((filter) => ({
            ...filter,
            value: convert(filter.value, binding(query, filter.field, "query", filter.operator), filter.field, "query", query.id),
        })),
    }))
    if (document.version === 1) return { ...document, queries }
    // One opaque value per page input. Bind it to every recipient, independently of display order.
    const pageValues = new Map<string, string>()
    for (const item of document.components) {
        if (item.type === "placeholder") continue
        for (const control of item.pageFilters ?? []) {
            if (control.defaultValue === undefined || pageValues.has(control.id)) continue
            const recipients = document.components.flatMap(recipient => {
                if (recipient.type === "placeholder") return []
                const target = recipient.pageFilters?.find(candidate => candidate.id === control.id)
                if (!target) return []
                const query = queryMap.get(recipient.queryId)
                if (!query || control.defaultValue !== target.defaultValue) throw new Error("Invalid shared default")
                return [binding(query, target.field, "page", recipient.id, target.id, target.operator, target.valueType)]
            }).sort()
            const value = convert(control.defaultValue, JSON.stringify(recipients), control.field, "page", item.id)
            if (typeof value !== "string") throw new Error("Invalid protected page default")
            pageValues.set(control.id, value)
        }
    }
    const components = document.components.map((item) => {
        if (item.type === "placeholder") return item
        const component = !item.pageFilters ? item : { ...item, pageFilters: item.pageFilters.map(control => {
            if (control.defaultValue === undefined) return control
            return { ...control, defaultValue: pageValues.get(control.id)! }
        }) }
        if (component.type === "count" && component.filters) {
            const query = queryMap.get(component.queryId)
            if (!query) throw new Error("Unknown count binding")
            return {
                ...component,
                filters: component.filters.map((filter) => ({
                    ...filter,
                    value: convert(filter.value, binding(query, filter.field, "count", component.id, filter.operator), filter.field, "count", component.id),
                })),
            }
        }
        if (component.type !== "table" || !component.controls) return component
        const query = queryMap.get(component.queryId)
        if (!query) throw new Error("Unknown table binding")
        const controls = component.controls.map((control) => {
            if (control.defaultValue === undefined) return control
            const value = convert(control.defaultValue, binding(query, control.field, "control", component.id, control.id, control.operator), control.field, "control", component.id)
            if (typeof value !== "string") throw new Error("Invalid protected default")
            return { ...control, defaultValue: value }
        })
        return { ...component, controls }
    })
    return { ...document, queries, components }
}

export function redactFilters(document: WorkspaceDocument | undefined) {
    const values = new Map<string, ProtectedValue>()
    if (!document) return { current: null, values }
    const prefix = PREFIX + randomUUID() + "_"
    const current = mapValues(document, (value, binding, field, kind, owner) => {
        const token = prefix + values.size + "__"
        values.set(token, { binding, value, field, kind, owner })
        return token
    })
    return { current, values }
}

// Recompute recipient identities from the authorized baseline, never from a proposed field mapping.
// Replay may drop a deleted recipient or duplicate a chart on its exact, already-bound query.
export function replayPageDefaults(redacted: ReturnType<typeof redactFilters>, proposed: WorkspaceDocument) {
    const { current, values } = redacted
    if (current?.version !== 2 || proposed.version !== 2 || ![...values.values()].some(v => v.kind === "page")) return values
    const next = new Map(values)
    const components = current.components.filter(item => proposed.components.some(c => c.id === item.id))
    for (const addition of proposed.components) {
        if (addition.type !== "chart" || !addition.pageFilters || current.components.some(c => c.id === addition.id)) continue
        const source = components.find(c => c.type === "chart" && c.queryId === addition.queryId &&
            c.xField === addition.xField && c.yField === addition.yField && isDeepStrictEqual(c.pageFilters, addition.pageFilters))
        if (source) components.push({ ...source, id: addition.id })
    }
    mapValues({ ...current, components }, (token, binding, field, kind, owner) => {
        if (kind === "page" && typeof token === "string") {
            const stored = values.get(token)
            if (stored?.kind === kind) next.set(token, { ...stored, binding, field, owner })
        }
        return token
    })
    return next
}

// Only an instruction about the condition can release its protected value.
function conditionEdit(clauses: string[], field: string): "remove" | "replace" | undefined {
    const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const name = "(?<![a-zA-Z0-9_])" + escaped + "(?![a-zA-Z0-9_])"
    const condition = "(?:固定\\s*)?(?:筛选(?:条件)?|过滤(?:条件)?|条件|默认值)"
    const subject = name + "\\s*(?:的\\s*)?" + condition
    // Anchor removal to the condition. A following possessive names a property of it.
    const remove = new RegExp("^(?:请)?(?:删除|移除|清除|清空|去掉|取消)\\s*(?:字段\\s*)?" + subject + "(?:[吧了])?$|^(?:please\\s+)?(?:remove|clear|delete)\\s+(?:the\\s+)?" + name + "\\s+filter$", "i")
    const replace = new RegExp("^(?:请)?(?:将|把)?" + subject + "\\s*(?:替换为|改为|改成|换成|设为|设置为)|^(?:please\\s+)?(?:replace|change)\\s+(?:the\\s+)?" + name + "\\s+filter\\s+(?:to|with)\\s", "i")
    for (const clause of clauses) {
        if (remove.test(clause)) return "remove"
        if (replace.test(clause)) return "replace"
    }
}

export function restoreFilters(document: WorkspaceDocument, values: Map<string, ProtectedValue>,
    edit?: { instruction: string; targetComponentId?: string },
): WorkspaceDocument {
    if (JSON.stringify(mapValues(document, () => "")).includes(PREFIX)) throw new Error("Misplaced protected value")
    const used = new Set<string>()
    const replacements = new Map<string, number>()
    const restored = mapValues(document, (value, binding, field, kind, owner) => {
        if (typeof value !== "string" || !value.includes(PREFIX)) {
            const key = JSON.stringify([kind, owner, field])
            replacements.set(key, (replacements.get(key) ?? 0) + 1)
            return value
        }
        const original = values.get(value)
        if (!original || original.binding !== binding || used.has(value)) throw new Error("Invalid protected value")
        used.add(value)
        return original.value
    })
    const clauses = (edit?.instruction ?? "").split(/[，,。;；！？!?]/).map((clause) => clause.trim()).filter((clause) =>
        !/不要|不能|不可|勿|禁止|保留|保持|不变|do not|don't|keep|preserve/i.test(clause),
    )
    const all = clauses.some((clause) => /^(?:请)?(?:清除|移除|清空|删除)(?:所有|全部)(?:固定)?(?:筛选(?:条件)?|过滤(?:条件)?|条件)$|^(?:please )?clear all filters$/i.test(clause))
    for (const [token, original] of values) {
        if (used.has(token)) continue
        if (original.kind === "sql") throw new Error("Missing protected SQL")
        const action = conditionEdit(clauses, original.field)
        const card = original.kind === "count" && original.owner === edit?.targetComponentId
        const replacementKey = JSON.stringify([original.kind, original.owner, original.field])
        const count = replacements.get(replacementKey) ?? 0
        const changeCount = clauses.some((clause) => /只统计|只计算|仅统计|改为统计|\bonly count\b/i.test(clause))
        if ((action === "replace" || (card && changeCount)) && count > 0) {
            replacements.set(replacementKey, count - 1)
            continue
        }
        const clearCard = card && clauses.some((clause) => /^(?:请)?(?:清空|移除|清除|删除)(?:卡片|本卡|专属|的|全部|所有)*(?:筛选(?:条件)?|过滤(?:条件)?|条件)$/.test(clause))
        if (action !== "remove" && !all && !clearCard) throw new Error("Missing protected value")
    }
    return restored
}
