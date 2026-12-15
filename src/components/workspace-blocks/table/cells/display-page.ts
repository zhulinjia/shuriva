import { compileDisplayPlan, DisplayPageBudget, type DisplayDecision } from "@shared/display-plan/evaluate"
import type { WorkspaceQuery, WorkspaceTableColumn } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import type { BlockConfig, BlockResult } from "../../shared/types.js"
import { transformColumn, transformText } from "../../shared/transform-display.js"
import { indexLookupFields, isUnmatched } from "../../shared/lookup-fields.js"

export type CellDecision = DisplayDecision & { deadline?: number; message?: string }
export type DisplayPage = Map<string, CellDecision[]>
const failed: CellDecision = { kind: "error", code: "invalid_input" }
const missing: CellDecision = { kind: "error", code: "field_missing" }
const inherit: DisplayDecision = { kind: "inherit" }

export function tableDecisions(
    page: DisplayPage, component: Pick<BlockConfig<"table">, "transforms">, result: Pick<BlockResult, "rows" | "transforms">,
) {
    if (!component.transforms?.length) return page
    const decisions = new Map(page)
    for (const { target } of component.transforms) {
        const display = transformColumn(component, target, result.transforms, result.rows.length)!
        decisions.set(target, result.rows.map((_, index) => display.state === "ready"
            ? { kind: "text", ruleId: "", value: transformText(display, index), deadline: display.deadline }
            : { kind: "error", code: "invalid_input", message: transformText(display, index) }))
    }
    return decisions
}

// No rule identifiers or custom literals are exposed by the history protocol.
function historical(mark: string | undefined): DisplayDecision {
    if (mark === "inherit") return inherit
    if (mark === "dash" || mark === "custom") return { kind: "text", value: mark === "dash" ? "-" : "已替换", ruleId: "" }
    return failed
}

export function displayPage(
    columns: readonly WorkspaceTableColumn[],
    rows: readonly WorkspaceQueryRow[],
    lookup?: WorkspaceQuery["lookup"],
    versionDisplay?: BlockResult["versionDisplay"],
    fields: readonly string[] = columns.map(({ field }) => field),
    budget = new DisplayPageBudget(),
): DisplayPage {
    const page: DisplayPage = new Map()
    if (!versionDisplay && !columns.some(({ displayPlan }) => displayPlan)) return page
    const related = indexLookupFields(fields, lookup)
    const ordered = [...columns].sort((a, b) => a.field < b.field ? -1 : a.field === b.field ? 0 : 1)
    for (const { field, displayPlan } of ordered) {
        if (versionDisplay) {
            const column = versionDisplay.find((item) => item.field === field)
            if (!column && !displayPlan) continue
            const marks = column?.marks
            page.set(field, rows.map((row, i) => marks?.length === rows.length && Object.hasOwn(row, field)
                ? historical(marks[i]) : failed))
            continue
        }
        if (!displayPlan) continue
        try {
            const values = rows.map((row) => {
                if (!Object.hasOwn(row, field)) return undefined
                if (related?.aliases.has(field) && row[related.matchField] !== 1) return undefined
                return row[field]
            })
            const decisions = compileDisplayPlan(displayPlan).page(values, budget)
            page.set(field, decisions.map((decision, i) => {
                const row = rows[i]!
                return Object.hasOwn(row, field) && isUnmatched(row, field, related) ? inherit : decision
            }))
        } catch {
            // A malformed plan must never re-enable the original value or break other columns.
            page.set(field, rows.map(() => failed))
        }
    }
    return page
}

// The edited field can exhaust the shared budget before a later column gets its turn.
// Other columns' data errors are local to them and cannot be caused by this edit.
export function displayPageIssue(columns: readonly WorkspaceTableColumn[], page: DisplayPage, field: string) {
    const target = page.get(field)?.find((item) => item.kind === "error")
    if (target && target.code !== "budget_exceeded") return "本页有数据无法处理，请检查字段和条件。"
    const affected = columns.filter((column) => page.get(column.field)?.some(
        (item) => item.kind === "error" && item.code === "budget_exceeded",
    ))
    if (!affected.length) return
    const labels = affected.map((column) => "「" + (column.label ?? column.field) + "」").join("、")
    return labels + "列本页处理超限，请简化规则或减少每页条数。"
}

// Rendering and both clipboard paths resolve the same response cell before considering its old formatting.
export function cellContent(
    row: WorkspaceQueryRow, column: WorkspaceTableColumn, lookup: ReturnType<typeof indexLookupFields>, decision?: CellDecision,
): CellDecision | { kind: "text"; value: string } {
    if (!Object.hasOwn(row, column.field) || (column.displayPlan && !decision)) return missing
    if (decision?.kind === "error") return decision
    // Copy may be requested before a throttled expiry timer has repainted the table.
    if (decision?.deadline !== undefined && performance.now() >= decision.deadline) return failed
    if (isUnmatched(row, column.field, lookup)) return { kind: "text" as const, value: "未匹配" }
    return decision ?? inherit
}
