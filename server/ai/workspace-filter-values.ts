import { isDeepStrictEqual } from "node:util"
import { createHash, randomUUID } from "node:crypto"
import type { WorkspaceDocument, WorkspaceQuery } from "../../shared/schemas/workspace.js"

type Value = WorkspaceQuery["filters"][number]["value"]
type ProtectedValue = { binding: string; value: Value; field: string; kind: string; owner: string }
const PREFIX = "__SHURIVA_FILTER_"

export function protectedFilterToken(value: Value) {
    return typeof value === "string" && value.includes(PREFIX) ? value : undefined
}

// Row filters, aggregate thresholds, card filters and control defaults have distinct token namespaces.
function mapValues(document: WorkspaceDocument, convert: (value: Value, binding: string, field: string, kind: string, owner: string) => Value): WorkspaceDocument {
    const queryMap = new Map(document.queries.map((query) => [query.id, query]))
    const binding = (query: WorkspaceQuery, field: string, ...parts: string[]) => {
        const linked = query.lookup?.fields.find(({ as }) => as === field)
        return JSON.stringify([query.id, query.datasourceId, query.table, query.metricId, field,
            ...(linked ? [query.lookup!.relationId, linked.field] : []), ...parts])
    }
    const queries = document.queries.map((query) => ({
        ...query,
        ...(query.sql && { sql: String(convert(query.sql, binding(query, "", "sql", ...query.fields), "", "sql", query.id)) }),
        ...(query.having && {
            having: query.having.map((filter) => {
                const aggregate = query.aggregates?.find(({ as }) => as === filter.field)
                // An identical alias can point at a different input after a relation or projection edit.
                const dependencies = new Set([query.timeBucket?.field, ...(query.groupBy ?? [])])
                if (aggregate && aggregate.fn !== "countRows") dependencies.add(aggregate.field)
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
    if (!current || ![...values.values()].some(v => v.kind === "page")) return values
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

// Compare the actual protected bindings after applying the edit. This is a
// request for consent, not an authorization inferred from a user's wording.
// Never send previous literals, opaque tokens or the digest to the model.
function filterDigest(parts: readonly unknown[]) {
    return createHash("sha256").update(JSON.stringify(parts)).digest("base64url")
}

export type ProtectedChange = { digest: string; message: string }

export function restoreFilters(document: WorkspaceDocument, values: Map<string, ProtectedValue>,
    edit?: { targetComponentId?: string; review: (change: ProtectedChange) => void },
): WorkspaceDocument {
    if (JSON.stringify(mapValues(document, () => "")).includes(PREFIX)) throw new Error("Misplaced protected value")
    const used = new Set<string>()
    const additions: string[] = []
    const restored = mapValues(document, (value, binding) => {
        const token = protectedFilterToken(value)
        if (!token) {
            additions.push(JSON.stringify([binding, value]))
            return value
        }
        const original = values.get(token)
        if (!original || original.binding !== binding || used.has(token)) throw new Error("Invalid protected value")
        used.add(token)
        return original.value
    })
    const affected: string[] = []
    const names: string[] = []
    for (const [token, original] of values) {
        if (used.has(token)) continue
        if (!edit || original.kind === "sql" || (edit.targetComponentId &&
            (original.kind !== "count" || original.owner !== edit.targetComponentId))) {
            throw new Error("Missing protected value")
        }
        // Use stable bindings and original values only inside the server-side
        // digest. Distinguish even two predicates on the same field and owner.
        affected.push(JSON.stringify([original.binding, original.value]))
        const role = original.kind === "control" || original.kind === "page" ? "默认值" : "筛选条件"
        names.push("「" + original.owner + " · " + original.field + "」的" + role)
    }
    if (affected.length && edit) {
        const action = additions.length ? "调整" : "移除"
        const digest = filterDigest(["protected", affected.sort(), additions.sort()])
        edit.review({ digest, message: "本次将" + action + "已保存的" + names.join("、") + "。是否继续？" })
    }
    return restored
}
