import { decimal } from "@shared/decimal"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import type { RecordView } from "@shared/schemas/workspace-blocks/record-view"

// The same arithmetic produces the script input and the display lookup key.
export function meanOf(values: readonly unknown[]) {
    const decimals = values.flatMap(value => decimal(value) ?? [])
    if (!decimals.length) return
    const count = BigInt(decimals.length)
    const precision = Math.max(6, ...decimals.map(item => item.scale))
    const sum = decimals.reduce((total, n) => total + n.units * 10n ** BigInt(precision - n.scale), 0n)
    const mean = (sum + (sum < 0n ? -1n : 1n) * (count / 2n)) / count
    const digits = String(mean < 0n ? -mean : mean).padStart(precision + 1, "0")
    const fraction = digits.slice(-precision).replace(/0+$/, "")
    return (mean < 0n ? "-" : "") + digits.slice(0, -precision) + (fraction ? "." + fraction : "")
}

export function recordInputs(view: RecordView | undefined, rows: readonly WorkspaceQueryRow[], field: string) {
    if (view?.kind === "alert" && view.valueField === field) return [String(view.threshold)]
    if (view?.kind !== "insight" || view.valueField !== field) return []
    const mean = meanOf(rows.map(row => row[field]))
    return mean === undefined ? [] : [mean]
}
