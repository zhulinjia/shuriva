import { asSchema, type JSONSchema7 } from "ai"
import { z } from "zod"
import type { ToolStep } from "../tools/types.js"

const shapes = new WeakMap<z.ZodType, JSONSchema7>()

// Keep the original Zod validator. The outline can omit prose already available
// in parameter help, but never relax an embedded object's key or value rules.
export function concise(schema: z.ZodType) {
    const current = shapes.get(schema)
    if (current) return current
    const json = asSchema(schema).jsonSchema
    if ("then" in json) throw new Error("Expected a static proposal declaration")
    const shape: JSONSchema7 = JSON.parse(JSON.stringify(json, (key, value) =>
        key === "$schema" || key === "description" && typeof value === "string" ? undefined : value))
    shapes.set(schema, shape)
    return shape
}

// Small object lists reused under different properties share one definition
// on the wire. Only lift a property if every variant using it agrees on shape.
export function embeddedFields(variants: readonly z.ZodObject[]) {
    const fields = new Map<string, { schema: z.ZodType; key: string; count: number; item?: string }>()
    const incompatible = new Set<string>()
    for (const variant of variants) {
        for (const [name, schema] of Object.entries(variant.shape)) {
            if (!(schema instanceof z.ZodType)) continue
            const shape = concise(schema)
            const key = JSON.stringify(shape)
            const prior = fields.get(name)
            if (prior) {
                if (prior.key !== key) incompatible.add(name)
                prior.count++
                continue
            }
            const item = shape.type === "array" && shape.items && !Array.isArray(shape.items) &&
                typeof shape.items === "object" && shape.items.additionalProperties === false ? JSON.stringify(shape.items) : undefined
            if (item || shape.additionalProperties === false) fields.set(name, { schema: schema.optional().meta({ ...shape }), key, count: 1, item })
            else incompatible.add(name)
        }
    }
    const shared: Record<string, z.ZodType> = {}
    const common: Record<string, z.ZodType> = {}
    for (const [name, field] of fields) {
        if (incompatible.has(name)) continue
        const bytes = Buffer.byteLength(field.key)
        if (bytes <= 768 && field.item && Array.from(fields.values()).some(other => other !== field && other.item === field.item))
            shared[name] = field.schema
        else if (bytes <= 360 && field.count > 1) common[name] = field.schema
    }
    return { shared, common }
}

// Help can focus the next proposal without making a capability lookup into
// binding evidence. Never inline an entire component (or its recursive union).
export function requestedFields(step: ToolStep, contracts: readonly z.ZodObject[], group: "component" | "operation",
    base: z.ZodRawShape) {
    const result = { ...base }
    let remaining = 1536
    function addNested(target: Record<string, z.ZodRawShape[string]>, name: string, value: unknown) {
        if (Object.hasOwn(target, name) || !(value instanceof z.ZodType)) return
        const shape = concise(value)
        if (![shape, ...shape.anyOf ?? []].some(s => typeof s === "object" && (s.type === "array" || s.type === "object"))) return
        const size = Buffer.byteLength(JSON.stringify(shape))
        if (size > remaining) return
        target[name] = value.optional().meta({ ...shape })
        remaining -= size
    }
    for (const contract of contracts) {
        const type = contract.shape.type
        if (!(type instanceof z.ZodLiteral) || typeof type.value !== "string") continue
        const key = `contract:${group}.${type.value}` as const
        const all = step.evidence.has(key)
        const sections = [...step.evidence].filter(item => item.startsWith(key + ":")).map(item => item.slice(key.length + 1))
        const requested = (path: string) => all || sections.some(section =>
            section === path || section.startsWith(path + ".") || path.startsWith(section + "."))
        if (!all && !sections.length) continue
        for (const [name, schema] of Object.entries(contract.shape)) {
            if (!requested(name) || !(schema instanceof z.ZodType)) continue
            if (contracts.some(other => other.shape[name] && other.shape[name] !== schema)) continue
            const prior = result[name]
            const container = prior instanceof z.ZodOptional && prior.unwrap()
            if (container instanceof z.ZodObject && schema instanceof z.ZodObject) {
                const additions = { ...container.shape }
                for (const [child, value] of Object.entries(schema.shape)) {
                    if (requested(name + "." + child)) addNested(additions, child, value)
                }
                result[name] = z.looseObject(additions).optional()
            } else addNested(result, name, schema)
        }
    }
    return result
}
