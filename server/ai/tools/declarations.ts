import { asSchema, jsonSchema, type ToolSet } from "ai"
import type { z } from "zod"
import { compactParameters } from "./compact-parameters.js"
import { proposalControlSchema } from "../schemas/control-intent.js"

export type ToolContract = {
    name: string
    description: string
    inputSchema: z.ZodType
    compact?: true
    /** Keep the original payload for bounded correction before applying schema defaults. */
    rawInput?: true | { omitOptional?: readonly string[]; compact?: true; controlIntents?: true; inferMetricField?: true }
}

// Planning tools still use the SDK's Zod validator after factoring the schema.
function compactValidated(input: z.ZodType) {
    const schema = asSchema(input)
    if ("then" in schema.jsonSchema) return schema
    const copy = structuredClone(schema.jsonSchema)
    compactParameters(copy)
    return jsonSchema(copy, { validate: schema.validate })
}

// Derive guidance from the real contract without mutating the SDK's schema or the execution validator.
function rawParameters(input: z.ZodType, options: NonNullable<ToolContract["rawInput"]>) {
    const schema = asSchema(input).jsonSchema
    if (options === true) return jsonSchema(schema)
    const copy = structuredClone(schema)
    const control = options.controlIntents && asSchema(proposalControlSchema).jsonSchema
    function visit(node: unknown, controlList = false) {
        if (!node || typeof node !== "object") return
        if (control && controlList && "items" in node) {
            node.items = structuredClone(control)
            return
        }
        if ("properties" in node && node.properties && typeof node.properties === "object") {
            if (inferMetricField && Reflect.get(node.properties, "type")?.const === "metric" &&
                "required" in node && Array.isArray(node.required)) {
                node.required = node.required.filter(key => key !== "field")
            }
            for (const key of omitted) {
                if ("required" in node && Array.isArray(node.required) && node.required.includes(key)) continue
                Reflect.deleteProperty(node.properties, key)
            }
        }
        for (const [key, child] of Object.entries(node)) visit(child, controlList || key === "controls" || key === "pageFilters")
    }
    const omitted = options.omitOptional ?? []
    const inferMetricField = options.inferMetricField
    if (omitted.length || control || inferMetricField) visit(copy)
    if (options.compact && !("then" in copy)) compactParameters(copy)
    return jsonSchema(copy)
}

/** Deliberately project only model-facing fields. Never expose a callback to the SDK. */
export function declarations(contracts: readonly ToolContract[]): ToolSet {
    const tools: ToolSet = {}
    for (const { name, description, inputSchema, rawInput, compact } of contracts) {
        if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name) || name === "finish_turn" || name === "assistant_step" || name in tools) {
            throw new Error("Invalid or duplicate tool registration")
        }
        tools[name] = {
            description, strict: false,
            inputSchema: rawInput ? rawParameters(inputSchema, rawInput) : compact ? compactValidated(inputSchema) : inputSchema,
        }
    }
    return tools
}
