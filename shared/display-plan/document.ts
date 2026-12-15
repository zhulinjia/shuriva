import type { WorkspaceDocument } from "../schemas/workspace.js"
import type { DisplayPlan } from "../schemas/workspace-blocks/display-plan.js"
import { conditionKey } from "../schemas/workspace-blocks/display-plan.js"

export function displayColumns(document: WorkspaceDocument) {
    const entries = new Map<string, { componentId: string; field: string; plan: DisplayPlan }>()
    if (document.version === 2) for (const table of document.components) {
        if (table.type !== "table") continue
        for (const { field, displayPlan } of table.columns ?? []) {
            if (displayPlan) entries.set(JSON.stringify([table.id, field]), { componentId: table.id, field, plan: displayPlan })
        }
    }
    return entries
}

export function planKey(plan?: DisplayPlan, withIds = true) {
    return JSON.stringify(plan?.rules.map((rule) => [withIds ? rule.id : null, conditionKey(rule.when), rule.then.value]) ?? [])
}

// An empty manifest still signals a client that understands and retains display rules.
export function displayChanges(before: WorkspaceDocument, after: WorkspaceDocument) {
    const prior = displayColumns(before)
    const next = displayColumns(after)
    if (!prior.size && !next.size) return undefined
    const columns = []
    for (const key of new Set([...prior.keys(), ...next.keys()])) {
        const left = prior.get(key)
        const right = next.get(key)
        if (planKey(left?.plan) === planKey(right?.plan)) continue
        const { componentId, field } = (right ?? left)!
        const priorIds = left?.plan.rules.map(({ id }) => id) ?? []
        const nextIds = right?.plan.rules.map(({ id }) => id) ?? []
        columns.push({ componentId, field, priorIds, nextIds })
    }
    return { version: 1 as const, columns }
}

// Assigned IDs may differ when a write response was lost. All other state must match.
export function comparableDisplayDocument(document: WorkspaceDocument) {
    const copy = structuredClone(document)
    for (const { plan } of displayColumns(copy).values()) {
        delete plan.bindingFingerprint
        plan.rules.forEach((rule, i) => { rule.id = String(i) })
    }
    return JSON.stringify(copy, (_, value: unknown) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) return value
        return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1))
    })
}
