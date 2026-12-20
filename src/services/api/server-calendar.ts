import { TIME_ZONE_HEADER } from "../../../shared/schemas/time-range.js"

let clock: { timeZone: string; formatter: Intl.DateTimeFormat; offset: number; stamp: number } | undefined
let current = { today: "", revision: 0 }
let timer: number | undefined
const listeners = new Set<() => void>()

// Derive the server's wall date even across DST or a sleeping browser tab.
export function serverToday() {
    return clock?.formatter.format(Date.now() + clock.offset)
}

function checkDay() {
    const today = serverToday()
    if (!today || today === current.today) return
    // The first response already used today's rule. Only a subsequent rollover needs a new query.
    current = { today, revision: current.today ? current.revision + 1 : 0 }
    listeners.forEach(notify => notify())
}

export function syncServerCalendar(headers: Headers) {
    const timeZone = headers.get(TIME_ZONE_HEADER)
    if (!timeZone) return
    const stamp = Date.parse(headers.get("date") ?? "")
    if (!Number.isFinite(stamp) || clock && stamp < clock.stamp) return
    try {
        const formatter = clock?.timeZone === timeZone ? clock.formatter : new Intl.DateTimeFormat("sv-SE", { timeZone })
        clock = { timeZone, formatter, offset: stamp - Date.now(), stamp }
    } catch {
        // Unrecognized proxy headers must not invalidate an otherwise usable query response.
        return
    }
    checkDay()
}

export function serverCalendar() {
    return current
}

export function observeServerCalendar(notify: () => void) {
    listeners.add(notify)
    if (listeners.size === 1) {
        checkDay()
        timer = window.setInterval(checkDay, 60_000)
        document.addEventListener("visibilitychange", checkDay)
    }
    return () => {
        listeners.delete(notify)
        if (!listeners.size) {
            window.clearInterval(timer)
            document.removeEventListener("visibilitychange", checkDay)
        }
    }
}
