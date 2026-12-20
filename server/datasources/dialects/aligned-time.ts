import type { AlignedBucket } from "../../../shared/precise-comparison.js"
import type { Datasource } from "../contracts.js"
import { periodBoundary } from "./sql.js"

type Bind = (value: number | string) => string

// Compare original timestamps before aggregation. A balanced CASE has
// logarithmic depth and one split per boundary. Never sum separately grouped
// results: a distinct buyer can occur on both sides of a natural hour.
export function alignedTimeSql(engine: Datasource["engine"], field: string, type: string, slots: AlignedBucket[]) {
    const before = (end: number, bind: Bind) =>
        periodBoundary(engine, { instant: new Date(end), type, precise: true }, field, "<", bind)

    function split(begin: number, end: number, bind: Bind): string {
        if (end - begin === 1) {
            const key = bind(slots[begin]!.key)
            return engine === "postgresql" ? `CAST(${key} AS TEXT)` : key
        }
        const mid = (begin + end) >>> 1
        const test = before(slots[mid]!.start, bind)
        return `CASE WHEN ${test} THEN ${split(begin, mid, bind)} ELSE ${split(mid, end, bind)} END`
    }

    // Unmatched calendar days (e.g. a leap day in the prior year) must
    // not fall into either adjacent group. Outer bounds use ordinary filters.
    function exclusions(bind: Bind) {
        const conditions: string[] = []
        for (let i = 1; i < slots.length; i++) {
            const left = slots[i - 1]!.end
            const right = slots[i]!.start
            if (left < right) {
                const upper = before(left, bind)
                const lower = periodBoundary(engine, { instant: new Date(right), type, precise: true }, field, ">=", bind)
                conditions.push(`(${upper} OR ${lower})`)
            }
        }
        return conditions
    }
    return { select: (bind: Bind) => split(0, slots.length, bind), exclusions }
}
