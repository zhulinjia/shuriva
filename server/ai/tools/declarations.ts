import { asSchema, jsonSchema, type ToolSet } from "ai"
import type { z } from "zod"

export type ToolContract = {
    name: string
    description: string
    inputSchema: z.ZodType
    /** Keep the original payload for bounded correction before applying schema defaults. */
    rawInput?: true | { omitOptional: readonly string[] }
}

// Derive guidance from the real contract without mutating the SDK's schema or the execution validator.
function rawParameters(input: z.ZodType, options: NonNullable<ToolContract["rawInput"]>) {
    const schema = asSchema(input).jsonSchema
    if (options === true) return jsonSchema(schema)
    const copy = structuredClone(schema)
    function visit(node: unknown) {
        if (!node || typeof node !== "object") return
        if ("properties" in node && node.properties && typeof node.properties === "object") {
            for (const key of omitted) {
                if ("required" in node && Array.isArray(node.required) && node.required.includes(key)) continue
                Reflect.deleteProperty(node.properties, key)
            }
        }
        for (const child of Object.values(node)) visit(child)
    }
    const omitted = options.omitOptional
    visit(copy)
    return jsonSchema(copy)
}

/** Deliberately project only model-facing fields. Never expose a callback to the SDK. */
export function declarations(contracts: readonly ToolContract[]): ToolSet {
    const tools: ToolSet = {}
    for (const { name, description, inputSchema, rawInput } of contracts) {
        if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name) || name === "finish_turn" || name === "assistant_step" || name in tools) {
            throw new Error("Invalid or duplicate tool registration")
        }
        tools[name] = {
            description, strict: false,
            inputSchema: rawInput ? rawParameters(inputSchema, rawInput) : inputSchema,
        }
    }
    return tools
}
