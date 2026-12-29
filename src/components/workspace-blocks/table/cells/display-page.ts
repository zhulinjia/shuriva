import type { WorkspaceTableColumn } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import type { DisplayResult, TransformValue } from "@shared/transform-result"
import type { BlockConfig, BlockResult } from "../../shared/types.js"
import { displayValue } from "../../shared/display-value.js"
import { transformColumn, transformText } from "../../shared/transform-display.js"

export type CellDecision = { kind: "text"; value: string; appearance?: DisplayResult; deadline?: number; derived?: ReadonlyMap<string, TransformValue> }
    | { kind: "error"; message?: string }
export type DisplayPage = Map<string, CellDecision[]>
const failed: CellDecision = { kind: "error" }

export function tableDecisions(
    component: Pick<BlockConfig<"table">, "transforms">, result: Pick<BlockResult, "rows" | "transforms">,
): DisplayPage {
    const decisions: DisplayPage = new Map()
    for (const { target, scope } of component.transforms ?? []) {
        const display = transformColumn(component, target, result.transforms, result.rows.length)!
        decisions.set(target, result.rows.map((_, index) => {
            const value = transformText(display, index)
            if (display.state !== "ready") return { kind: "error", message: value }
            const output = display.values[index]
            const appearance = output && typeof output === "object" ? output : undefined
            return { kind: "text", value, appearance, deadline: display.deadline,
                derived: scope === "value" ? display.derived : undefined }
        }))
    }
    return decisions
}

export function decisionAt(page: DisplayPage | undefined, field: string, index: number) {
    const column = page?.get(field)
    return column ? column[index] ?? failed : undefined
}

// Clipboard, records and table cells all check the same lease at the point of use.
export function cellContent(row: WorkspaceQueryRow, column: WorkspaceTableColumn, decision?: CellDecision): CellDecision {
    if (!Object.hasOwn(row, column.field)) return failed
    if (decision?.kind === "text" && decision.deadline !== undefined && performance.now() >= decision.deadline) return failed
    return decision ?? { kind: "text", value: displayValue(row[column.field]) }
}
