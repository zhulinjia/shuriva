import { resolveBindingTable, type WorkspaceBindingSources } from "../workspaces/runtime-validation.js"
import { isDeepStrictEqual } from "node:util"
import { createHash, randomUUID } from "node:crypto"
import type { WorkspaceDocument, WorkspaceQuery } from "../../shared/schemas/workspace.js"

type Value = WorkspaceQuery["filters"][number]["value"]
type ProtectedValue = { binding: string; value: Value; field: string; kind: string; owner: string }
const PREFIX = "__SHURIVA_FILTER_"

export function protectedFilterToken(value: Value) {
    return typeof value === "string" && value.includes(PREFIX) ? value : undefined
}

// Only non-SQL filter operands and interactive defaults are private.
function mapValues(document: WorkspaceDocument, convert: (value: Value, binding: string, field: string, kind: string, owner: string) => Value): WorkspaceDocument {
    const queryMap = new Map(document.queries.map((query) => [query.id, query]))
    const binding = (query: WorkspaceQuery, field: string, ...parts: string[]) =>
        JSON.stringify([query.id, query.datasourceId, query.table, field, ...parts])
    const queries = document.queries.map((query) => ({
        ...query,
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

// The same output name can refer to a different SQL column after query.replace.
// Only recompile changed bindings that are about to reuse a protected default.
export function verifyControlDefaults(current: WorkspaceDocument | null, candidate: WorkspaceDocument, sources?: WorkspaceBindingSources, restoredOwner?: string) {
    if (!current) return
    const projections = new Map<WorkspaceQuery, ReturnType<typeof resolveBindingTable>>()
    function origin(query: WorkspaceQuery, field: string) {
        if (query.inputs?.includes(field)) return { input: field }
        const source = sources?.get(query.datasourceId)
        if (!source) return
        if (!projections.has(query)) projections.set(query, resolveBindingTable(query, source))
        return projections.get(query)?.dataset.origins.get(field)
    }
    for (const item of candidate.components) {
        if (item.type === "placeholder" || restoredOwner && item.id !== restoredOwner) continue
        // A selected component gets its original page filters back after validation.
        // Those are already unredacted and never appeared in the proposal.
        const local = !restoredOwner && item.type === "table" ? item.controls : undefined
        const controls = [...item.pageFilters ?? [], ...local ?? []]
        for (const control of controls) {
            if (control.defaultValue === undefined || !restoredOwner && !protectedFilterToken(control.defaultValue)) continue
            const before = current.queries.find(q => q.id === item.queryId)
            const after = candidate.queries.find(q => q.id === item.queryId)
            if (!before || !after || before.api?.revision !== after.api?.revision) throw new Error("Changed default binding")
            if (before.sql === after.sql && !!before.inputs?.includes(control.field) === !!after.inputs?.includes(control.field)) continue
            const prior = origin(before, control.field)
            if (!prior || !isDeepStrictEqual(prior, origin(after, control.field))) throw new Error("Changed default field")
        }
    }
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
        if (!edit || (edit.targetComponentId &&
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
