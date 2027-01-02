import type { WorkspaceTableColumn } from "./schemas/workspace-blocks/table.js"

export function pinOrder(pin: WorkspaceTableColumn["pin"]) {
    return pin === "left" ? -1 : pin === "right" ? 1 : 0
}

// Unconfigured outputs retain query order, including when only a few columns are pinned or moved.
export function defaultTableColumns(fields: readonly string[], columns?: readonly WorkspaceTableColumn[]) {
    const byField = new Map(columns?.map(column => [column.field, column]))
    const originals = fields.map((field): WorkspaceTableColumn => byField.get(field) ?? { field })
    const slots = originals.map(({ width, pin, hidden, wrap, align }, slot) => ({ slot, width, pin, hidden, wrap, align }))
    slots.sort((a, b) => {
        const left = originals[a.slot]?.order
        const right = originals[b.slot]?.order
        return pinOrder(a.pin) - pinOrder(b.pin) || (left ?? a.slot) - (right ?? b.slot) ||
            Number(left === undefined) - Number(right === undefined)
    })
    return { originals, slots }
}

const settings = {
    width: "列宽", order: "顺序", pin: "固定位置", wrap: "换行", align: "对齐", group: "表头分组", hint: "列说明",
} as const

export function columnChanges(before?: WorkspaceTableColumn, after?: WorkspaceTableColumn) {
    const changed: string[] = []
    if (Boolean(before?.hidden) !== Boolean(after?.hidden)) changed.push(after?.hidden ? "隐藏列" : "显示列")
    for (const key of Object.keys(settings) as (keyof typeof settings)[]) {
        if (before?.[key] !== after?.[key]) changed.push("调整" + settings[key])
    }
    return changed
}
