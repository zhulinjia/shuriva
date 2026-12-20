import type { z } from "zod"
import type { interactiveDocument } from "../workspace.js"

type Block = Exclude<z.infer<typeof interactiveDocument>["components"][number], { type: "placeholder" }>

// The same keys restrict both what may be proposed and what may be saved on an API result.
const unavailable = {
    pageFilters: (c) => c.pageFilters?.length,
    controls: (c) => c.type === "table" && c.controls?.length,
    recordView: (c) => c.type === "table" && c.recordView,
    form: (c) => c.type === "table" && c.form,
    displayRule: (c) => c.type === "table" && c.columns?.some(column => column.displayPlan),
    addRowDetail: (c) => c.type === "detail" && c.rowFrom,
    period: (c) => c.period,
    time: (c) => c.type === "chart" && c.time,
    analysis: (c) => c.type === "chart" && c.analysis,
} satisfies Record<string, (component: Block) => unknown>

export function apiRestrictsEdit(operation: string) {
    return Object.hasOwn(unavailable, operation)
}

export function invalidApiBlock(component: Block) {
    return component.type === "count" || component.transforms?.length || component.subview ||
        component.type === "table" && (component.rowsFrom || component.views) ||
        Object.values(unavailable).some(test => test(component))
}
