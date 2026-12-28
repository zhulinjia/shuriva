import { asSchema, jsonSchema, type JSONSchema7, type ToolSet } from "ai"
import type { z } from "zod"
import { compactParameters } from "./compact-parameters.js"

export type ToolContract = {
    name: string
    description: string
    inputSchema: z.ZodType
    /** A short, discoverable projection of the model input, never a validation authority. */
    outline?: z.ZodType
    rawInput?: true | "compact"
}

const parameters = new WeakMap<z.ZodType, { compact?: JSONSchema7; full?: JSONSchema7 }>()
// Both the overview and on-demand contracts use the same projection. Never
// expose server-owned bindings or mutate Zod's authoritative validation rules.
export function publicParameters(input: z.ZodType, projection: NonNullable<ToolContract["rawInput"]>): JSONSchema7 {
    const format = projection === true ? "full" : "compact"
    const entry = parameters.get(input) ?? {}
    if (entry[format]) return structuredClone(entry[format])
    const schema = asSchema(input).jsonSchema
    if ("then" in schema) throw new Error("Expected a static tool contract")
    const copy = structuredClone(schema)
    function visit(node: unknown) {
        if (!node || typeof node !== "object") return
        // Zod emits both the UUID format and a long UUID regex on each source.
        if ("format" in node && node.format === "uuid") Reflect.deleteProperty(node, "pattern")
        for (const child of Object.values(node)) visit(child)
    }
    visit(copy)
    if (projection !== true) compactParameters(copy)
    entry[format] = structuredClone(copy)
    parameters.set(input, entry)
    return copy
}

/** Deliberately project only model-facing fields. Never expose a callback to the SDK. */
export function declarations(contracts: readonly ToolContract[]): ToolSet {
    const tools: ToolSet = {}
    for (const { name, description, inputSchema, outline, rawInput } of contracts) {
        if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name) || name === "finish_turn" || name === "assistant_step" || name in tools) {
            throw new Error("Invalid or duplicate tool registration")
        }
        tools[name] = {
            description, strict: false,
            inputSchema: rawInput ? jsonSchema(publicParameters(outline ?? inputSchema, rawInput)) : outline ?? inputSchema,
        }
    }
    return tools
}
