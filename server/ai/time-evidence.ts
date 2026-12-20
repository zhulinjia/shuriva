import { localDay, step, shiftDay } from "../../shared/calendar-days.js"
import type { TimeRange } from "../../shared/schemas/time-range.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { DraftRequest } from "./draft-validation.js"

function day(year: string, month: string, date: string) {
    return [year, month.padStart(2, "0"), date.padStart(2, "0")].join("-")
}

// Date evidence is used for validation and redaction only. A day number on
// its own is a relative calendar expression and cannot justify a fixed date.
export function statedDates(texts: (string | undefined)[], today = localDay(new Date())) {
    const dates = new Set<string>()
    const thisYear = today.slice(0, 4)
    for (const raw of texts) {
        if (!raw) continue
        const text = raw.normalize("NFKC").replace(/\s*(年|月|日|号|到|至)\s*/gu, "$1")
        for (const m of text.matchAll(/(?<!\d)(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?!\d)/gu)) {
            dates.add(day(m[1]!, m[2]!, m[3]!))
        }
        for (const m of text.matchAll(/(?<!\d)(?:(\d{4})年)?(\d{1,2})月(\d{1,2})(?!\d)[号日]?(?:[到至~—-](?:(\d{4})年)?(?:(\d{1,2})月)?(\d{1,2})(?!\d)[号日]?)?/gu)) {
            const year = m[1] ?? thisYear
            dates.add(day(year, m[2]!, m[3]!))
            if (m[6]) dates.add(day(m[4] ?? year, m[5] ?? m[2]!, m[6]))
        }
        // A stated calendar month denotes its full interval.
        for (const m of text.matchAll(/(?<!\d)(\d{4})年(\d{1,2})月(?!\d)(?:[到至~—-](?:(\d{4})年)?(\d{1,2})月(?!\d))?/gu)) {
            const endYear = m[3] ?? m[1]!
            const endMonth = m[4] ?? m[2]!
            const finalMonth = day(endYear, endMonth, "01")
            if (!Number.isFinite(Date.parse(finalMonth)) || finalMonth === "9999-12-01") continue
            dates.add(day(m[1]!, m[2]!, "01"))
            dates.add(shiftDay(step(finalMonth, "month"), -1))
        }
    }
    return dates
}

export function confirmedDateRange(range: TimeRange, request: DraftRequest, previous?: TimeRange) {
    if (range.type !== "fixed") return true
    const retained = previous?.type === "fixed" ? previous : undefined
    const dates = statedDates([request.instruction, request.clarification, request.goal], request.today)
    return (range.from === retained?.from || dates.has(range.from)) && (range.to === retained?.to || dates.has(range.to))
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
