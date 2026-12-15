import type { DisplayRule } from "@shared/schemas/workspace-blocks/display-plan"
import type { DisplayFormulaResult } from "@shared/schemas/display-formula"

export type DisplayFormulaTools = {
    compile(source: string, signal: AbortSignal): Promise<DisplayFormulaResult>
    templates: readonly { label: string; rule: DisplayRule }[]
}
