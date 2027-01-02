import type { z } from "zod"
import type { interactiveDocument } from "../workspace.js"

type Block = Exclude<z.infer<typeof interactiveDocument>["components"][number], { type: "placeholder" }>

// The same keys restrict both what may be proposed and what may be saved on an API result.
const unavailable = {
    form: (c) => c.type === "table" && c.form,
    addRowDetail: (c) => c.type === "detail" && c.rowFrom,
} satisfies Record<string, (component: Block) => unknown>

export function apiRestrictsEdit(operation: string) {
    return Object.hasOwn(unavailable, operation)
}

export function invalidApiBlock(component: Block) {
    return component.type === "table" && component.rowsFrom ||
        Object.values(unavailable).some(test => test(component))
}
