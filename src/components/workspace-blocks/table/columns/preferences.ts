import type { WorkspaceTableColumn as Column } from "@shared/schemas/workspace"
import { maxWidth, minWidth, preferencesSchema, type LayoutPatch, type Preferences } from "./schemas/preferences.js"

export { minWidth, maxWidth, type LayoutPatch, type Preferences }

export function clampWidth(value: number) {
    return Math.round(Math.max(minWidth, Math.min(maxWidth, value)))
}

function hash(value: string) {
    // Non-secret identifier to invalidate stale preferences, never an authorization token.
    let a = 0x811c9dc5
    let b = 0x9e3779b9
    for (let i = 0; i < value.length; i++) {
        a = Math.imul(a ^ value.charCodeAt(i), 16777619)
        b = Math.imul(b ^ value.charCodeAt(i), 0x85ebca6b)
    }
    return (a >>> 0).toString(36) + "." + (b >>> 0).toString(36)
}

export function preferenceKey(storageKey?: string) {
    return storageKey ? "shuriva.table.layout." + hash(storageKey) : undefined
}

function pinOrder(pin: Column["pin"]) {
    return pin === "left" ? -1 : pin === "right" ? 1 : 0
}

export function defaultLayout(fields: readonly string[], columns?: readonly Column[]) {
    const byField = new Map(columns?.map((column) => [column.field, column]))
    const originals = fields.map((field): Column => byField.get(field) ?? { field })
    const signature = hash(JSON.stringify(originals.map(({ field, width, order, pin, hidden, wrap, align, group }) =>
        [field, width, order, pin, hidden, wrap, align, group],
    )))
    const slots = originals.map(({ width, pin, hidden, wrap, align }, slot) => ({ slot, width, pin, hidden, wrap, align }))
    slots.sort((a, b) => {
        const left = originals[a.slot]?.order
        const right = originals[b.slot]?.order
        return pinOrder(a.pin) - pinOrder(b.pin) || (left ?? a.slot) - (right ?? b.slot) ||
            Number(left === undefined) - Number(right === undefined)
    })
    const defaults: Preferences = { signature, slots, density: "normal" }
    return { originals, defaults }
}

export function parsePreferences(raw: string | null, defaults: Preferences) {
    if (!raw || raw.length > 20_000) return defaults
    try {
        const parsed = preferencesSchema.safeParse(JSON.parse(raw))
        if (!parsed.success || parsed.data.signature !== defaults.signature) return defaults
        const slots = parsed.data.slots
        if (slots.length !== defaults.slots.length || new Set(slots.map((item) => item.slot)).size !== slots.length ||
            slots.every((item) => item.hidden) || slots.some((item, index) =>
                item.slot >= slots.length || (index > 0 && pinOrder(item.pin) < pinOrder(slots[index - 1]?.pin)),
            )) return defaults
        return parsed.data
    } catch {
        return defaults
    }
}

export function layoutColumns(originals: readonly Column[], preferences: Preferences) {
    return preferences.slots.map(({ slot, ...settings }, order): Column => ({
        ...originals[slot]!, ...settings, width: settings.width, order,
    }))
}

export function hasLayoutChanges(prefs: Preferences, defaults: Preferences) {
    return prefs.slots.some((item, index) => {
        const base = defaults.slots[index]
        return !base || base.slot !== item.slot || base.width !== item.width ||
            (base.pin ?? "none") !== (item.pin ?? "none") || Boolean(base.hidden) !== Boolean(item.hidden) ||
            (base.align ?? "left") !== (item.align ?? "left") || (base.wrap ?? true) !== (item.wrap ?? true)
    })
}

export function changeColumn(preferences: Preferences, index: number, patch: LayoutPatch) {
    const slots = preferences.slots.map((slot, i) => i === index ? { ...slot, ...patch } : slot)
    if (slots.every((item) => item.hidden)) return preferences
    if (patch.pin) slots.sort((a, b) => pinOrder(a.pin) - pinOrder(b.pin))
    return { ...preferences, slots }
}

export function moveColumn(preferences: Preferences, from: number, to: number) {
    const slots = [...preferences.slots]
    const item = slots[from]
    const destination = slots[to]
    if (!item || !destination || from === to) return preferences
    slots.splice(from, 1)
    slots.splice(to, 0, { ...item, pin: destination.pin ?? "none" })
    return { ...preferences, slots }
}
