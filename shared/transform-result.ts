import { tableTones, type TableTone } from "./schemas/workspace-blocks/table-format.js"

export const displayIcons = ["alert", "check", "up", "down"] as const
export const displayPresentations = ["badge", "plain"] as const
export type DisplayResult = {
    text: string | null
    tone?: TableTone
    icon?: (typeof displayIcons)[number]
    presentation?: (typeof displayPresentations)[number]
}
export type TransformValue = string | number | null | DisplayResult

// Values cross two boundaries, first from the guest and then from the Worker.
// Only inert own data properties belong to the display contract.
export function isDisplayResult(value: unknown): value is DisplayResult {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, "text")) return false
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return false
    for (const key of Reflect.ownKeys(value)) {
        const entry = Object.getOwnPropertyDescriptor(value, key)
        if (!entry?.enumerable || !Object.hasOwn(entry, "value")) return false
        const field: unknown = entry.value
        if (key === "text") {
            if (field !== null && typeof field !== "string") return false
        } else {
            const choices: readonly string[] | undefined = key === "tone" ? tableTones : key === "icon" ? displayIcons
                : key === "presentation" ? displayPresentations : undefined
            if (!choices || typeof field !== "string" || !choices.includes(field)) return false
        }
    }
    return true
}

export function validTransformValue(value: unknown, output: "text" | "number"): value is TransformValue {
    if (value === null) return true
    if (output === "text") return typeof value === "string" || isDisplayResult(value)
    return typeof value === "number" && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))
}

export function displayText(value: TransformValue | undefined) {
    if (value === undefined) return "未匹配"
    const text = value !== null && typeof value === "object" ? value.text : value
    return text === null ? "—" : String(text)
}
