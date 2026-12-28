import { z } from "zod"
import { proposalSchema } from "./workspace-tool-input.js"

// Read the model-facing outline. A focused edit may expose fewer modes
// than the full document validator accepts.
export function workspaceModesOf(contract?: z.ZodType) {
    const mode = contract instanceof z.ZodObject ? contract.shape.mode : undefined
    const available = mode instanceof z.ZodEnum ? mode.options : mode instanceof z.ZodLiteral ? [mode.value] : []
    return available.filter((value): value is string => proposalSchema.shape.mode.safeParse(value).success)
}
