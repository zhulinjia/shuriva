import { z } from "zod"

// Opt in only value-free contract explanations. Ordinary Zod messages can
// contain rejected values, identifiers or full expressions.
export function publicRule(message: string, publicReason = message) {
    return { message, params: { publicReason } }
}

// Only named properties of static input schemas are public. In particular the
// keys of records (e.g. SQL parameter names) are values, even if a key happens
// to be spelled like a public property. Never derive this index from a request.
export function protocolFields(schemas: Iterable<unknown>) {
    const names = new Set<string>()
    const choices = new Set<unknown>()
    const records = new Set<string>()
    const visited = new Set<z.ZodType>()
    function collect(schema: unknown, property?: string) {
        if (!(schema instanceof z.ZodType)) return
        if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable || schema instanceof z.ZodDefault) {
            collect(schema.unwrap(), property)
            return
        }
        if (schema instanceof z.ZodRecord && property) records.add(property)
        if (visited.has(schema)) return
        visited.add(schema)
        if (schema instanceof z.ZodObject) {
            for (const [key, child] of Object.entries(schema.shape)) {
                names.add(key)
                collect(child, key)
            }
        } else if (schema instanceof z.ZodUnion) {
            for (const option of schema.options) collect(option, property)
        } else if (schema instanceof z.ZodArray) collect(schema.element)
        else if (schema instanceof z.ZodEnum) for (const value of schema.options) choices.add(value)
        else if (schema instanceof z.ZodLiteral) for (const value of schema.values) choices.add(value)
        else if (schema instanceof z.ZodPipe) collect(schema.in, property)
    }
    for (const schema of schemas) collect(schema)
    function pathOf(path: readonly PropertyKey[]): (string | number)[] {
        let hidden = false
        return path.slice(0, 16).map(key => {
            if (!hidden && typeof key === "number" && Number.isSafeInteger(key) && key >= 0) return key
            if (!hidden && typeof key === "string" && names.has(key)) {
                hidden = records.has(key)
                return key
            }
            return "*"
        })
    }
    return { names, choices, pathOf }
}
