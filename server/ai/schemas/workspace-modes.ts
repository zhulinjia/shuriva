import { z } from "zod"
import { proposalSchema } from "./workspace-tool-input.js"

// Derive execution modes from the authorized contract, independently of presentation hints.
export function workspaceModesOf(contract?: z.ZodType): string[] {
    if (contract instanceof z.ZodDiscriminatedUnion) return contract.options.flatMap((option): string[] => workspaceModesOf(option as z.ZodType))
    const mode = contract instanceof z.ZodObject ? contract.shape.mode : undefined
    const available = mode instanceof z.ZodEnum ? mode.options : mode instanceof z.ZodLiteral ? [mode.value] : []
    return available.filter((value): value is string => proposalSchema.shape.mode.safeParse(value).success)
}
