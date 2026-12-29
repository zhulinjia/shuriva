import type { TransformBinding } from "@shared/schemas/browser-transform"
import { displayText, validTransformValue } from "@shared/transform-result"
import type { BlockResult, TransformDisplay } from "./types.js"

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
        if (value !== undefined && !validTransformValue(value, binding.output)) return { state: "failed" }
    }
    if (display.derived) {
        if (binding.scope !== "value") return { state: "failed" }
        for (const value of display.derived.values()) {
            if (!validTransformValue(value, binding.output)) return { state: "failed" }
        }
    }
    return display
}

const status = {
    failed: "本次处理失败",
    paused: "已暂停处理",
    confirmation: "待确认处理",
    pending: "正在处理…",
}

export function transformText(display: TransformDisplay, index: number) {
    if (display.state !== "ready") return status[display.state]
    return displayText(display.values[index])
}
