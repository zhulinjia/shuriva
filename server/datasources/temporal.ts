import { calendarDaySchema } from "../../shared/schemas/time-range.js"

// Validate the calendar and clock separately. A zone-less value keeps its original wall time.
const clock = /^[T ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))?$/

export function temporalFormat(value: string): "date" | "datetime" | undefined {
    if (value[4] !== "-" || value[7] !== "-" || !calendarDaySchema.safeParse(value.slice(0, 10)).success) return
    if (value.length === 10) return "date"
    if (clock.test(value.slice(10))) return "datetime"
}
