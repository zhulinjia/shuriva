import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"

// This is a privacy check on saved text, never a temporal interpretation.
// Suppress an exposed year or month/day pair regardless of language or separators.
export function containsPrivateDate(text: string, dates: ReadonlySet<string>) {
    if (!dates.size) return false
    const numbers = text.normalize("NFKC").match(/[0-9]+/gu)
    if (!numbers) return false
    for (const date of dates) {
        const [year, month, day] = date.split("-")
        if (numbers.includes(year!)) return true
        if (numbers.some((token, i) =>
            (Number(token) === Number(month) && Number(numbers[i + 1]) === Number(day)) ||
            (Number(token) === Number(day) && Number(numbers[i + 1]) === Number(month)))) return true
    }
    return false
}

export function privateDates(document?: WorkspaceDocument) {
    const dates = new Set<string>()
    for (const component of document?.components ?? []) {
        if (component.type === "placeholder") continue
        const range = component.period?.range ?? (component.type === "chart" && component.time?.range)
        if (range && range.type === "fixed") {
            dates.add(range.from)
            dates.add(range.to)
        }
    }
    return dates
}
