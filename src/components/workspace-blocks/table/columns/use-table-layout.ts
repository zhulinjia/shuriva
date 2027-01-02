import { useMemo, useState } from "react"
import type { WorkspaceTableColumn as Column } from "@shared/schemas/workspace"
import {
    changeColumn, defaultLayout, hasLayoutChanges, layoutColumns, moveColumn, parsePreferences, preferenceKey,
    type LayoutPatch, type Preferences,
} from "./preferences"

function read(key: string | undefined, defaults: Preferences): Preferences {
    try {
        if (!key) return defaults
        const prefs = parsePreferences(localStorage.getItem(key), defaults)
        const density = localStorage.getItem(key + ".density")
        return density === "compact" || density === "relaxed" ? { ...prefs, density } : prefs
    } catch {
        return defaults
    }
}

export function useTableLayout(fields: readonly string[], config?: readonly Column[], storageKey?: string, viewId?: string) {
    const { originals, defaults } = useMemo(() => defaultLayout(fields, config), [fields, config])
    const key = preferenceKey(storageKey)
    const [state, setState] = useState(() => ({ key, viewId, prefs: read(key, defaults), failed: false }))
    const changed = state.key !== key || state.viewId !== viewId || state.prefs.signature !== defaults.signature
    const prefs = changed ? read(key, defaults) : state.prefs
    if (changed) setState({ key, viewId, prefs, failed: false })
    const columns = useMemo(() => layoutColumns(originals, prefs), [originals, prefs])
    const visible = useMemo(() => columns.filter((item) => !item.hidden), [columns])
    const [settings, showSettings] = useState<string | boolean>(false)

    function save(next: Preferences) {
        let failed = false
        if (key) {
            try {
                if (next.density === "normal") localStorage.removeItem(key + ".density")
                else localStorage.setItem(key + ".density", next.density)
                if (!hasLayoutChanges(next, defaults)) localStorage.removeItem(key)
                else localStorage.setItem(key, JSON.stringify(next))
            } catch {
                failed = true
            }
        }
        setState({ key, viewId, prefs: next, failed })
    }

    return {
        columns, settings, showSettings,
        visible,
        hasChanges: hasLayoutChanges(prefs, defaults),
        density: prefs.density,
        persistent: Boolean(key),
        failed: state.failed,
        change(field: string, patch: LayoutPatch) {
            save(changeColumn(prefs, fieldsIndex(field), patch))
        },
        move(field: string, target: string) {
            save(moveColumn(prefs, fieldsIndex(field), fieldsIndex(target)))
        },
        setDensity(density: Preferences["density"]) {
            save({ ...prefs, density })
        },
        showAll() {
            save({ ...prefs, slots: prefs.slots.map((item) => ({ ...item, hidden: false })) })
        },
        clearOverrides() {
            save({ ...defaults, density: prefs.density })
        },
        reset() {
            save(defaults)
        },
    }

    function fieldsIndex(field: string) {
        return columns.findIndex((item) => item.field === field)
    }
}

export type TableLayout = ReturnType<typeof useTableLayout>
