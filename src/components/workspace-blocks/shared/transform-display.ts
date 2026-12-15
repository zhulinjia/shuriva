import type { TransformBinding } from "@shared/schemas/browser-transform"
import type { ValueFormat } from "@shared/schemas/workspace-blocks/value-format"
import type { BlockResult, TransformDisplay } from "./types.js"
import { formattedValue } from "./scalar.js"

type Source = { transforms?: readonly TransformBinding[] }

// Only the document can say that a field is unbound. A missing response is never
// permission to use a bound field's raw value. Reject malformed columns as a unit.
export function transformColumn(
    component: Source, field: string, transforms: BlockResult["transforms"], count: number,
): TransformDisplay | undefined {
    const binding = component.transforms?.find((item) => item.target === field)
    if (!binding) return
    const display = transforms?.get(field)
    if (!display) return { state: "pending" }
    if (display.state !== "ready") return display
    if (!Number.isFinite(display.deadline) || performance.now() >= display.deadline) return { state: "paused" }
    if (display.values.length !== count) return { state: "failed" }
    for (let i = 0; i < count; i++) {
        const value = display.values[i]
        if (!Object.hasOwn(display.values, i)) return { state: "failed" }
        if (value == null) continue
        if (binding.output === "text" ? typeof value !== "string" : !Number.isFinite(value)) return { state: "failed" }
    }
    return display
}

const status = {
    failed: "本次处理失败",
    paused: "已暂停处理",
    confirmation: "待确认处理",
    pending: "正在处理…",
}

export function transformText(display: TransformDisplay, index: number, format?: ValueFormat) {
    if (display.state !== "ready") return status[display.state]
    const value = display.values[index]
    if (value === undefined) return "未匹配"
    return formattedValue(value, typeof value === "number" ? format : undefined)
}
