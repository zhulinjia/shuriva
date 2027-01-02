import { asSchema, type JSONSchema7 } from "ai"
import { z } from "zod"

// Model guidance only. Derive every variant and its required keys from the
// executable schema. More complex properties can be inspected individually.
function fieldType(property: JSONSchema7 | boolean, terse: boolean): string {
    if (typeof property === "boolean") return ""
    if (property.enum) return property.enum.join("|")
    if (property.const !== undefined) return String(property.const)
    if (property.items && !Array.isArray(property.items)) {
        const item = fieldType(property.items, false)
        return terse && item === "object" ? "[]" : "[" + (item || "string") + "]"
    }
    if (property.type === "string" || terse && property.type === "object") return ""
    return property.type?.toString() ?? ""
}

function signature(properties: JSONSchema7["properties"], required: string[] = [], terse = false) {
    return Object.entries(properties ?? {}).flatMap(([key, value]) => {
        const type = fieldType(value, terse)
        return [key + (required.includes(key) ? "" : "?") + (type ? "=" + type : "")]
    }).join(",")
}

const signatures = new WeakMap<z.ZodObject, string>()
const shortSignatures = new WeakMap<z.ZodObject, string>()
export function requiredOutline(schema: z.ZodObject) {
    const shape = asSchema(schema).jsonSchema
    if ("then" in shape) throw new Error("Expected a static tool declaration")
    const required = shape.required ?? []
    const fields = Object.fromEntries(Object.entries(shape.properties ?? {}).filter(([name]) => required.includes(name)))
    return signature(fields, required, true)
}

export function outline(schema: z.ZodObject, terse = false) {
    const cache = terse ? shortSignatures : signatures
    const known = cache.get(schema)
    if (known) return known
    const shape = asSchema(schema).jsonSchema
    if ("then" in shape) throw new Error("Expected a static tool declaration")
    const value = "{" + signature(shape.properties, shape.required, terse) + "}"
    cache.set(schema, value)
    return value
}

export function variants(options: readonly z.ZodObject[], key: "kind" | "type", nested?: z.ZodRawShape) {
    const names = options.map(option => {
        const field = option.shape[key]
        if (!(field instanceof z.ZodLiteral) || typeof field.value !== "string") throw new Error("Missing tool discriminator")
        return field.value
    })
    return z.looseObject({ [key]: z.enum(names), ...nested })
        .describe("按对象格式填参数，? 可选。\n" + options.map(option => outline(option, !!nested)).join("\n"))
}
