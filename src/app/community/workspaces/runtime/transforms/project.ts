import { indexLookupFields, isUnmatched } from "@/components/workspace-blocks/shared/lookup-fields"
import { transformAllowed, transformFieldAllowed, transformLimits, type TransformSpec } from "@shared/schemas/browser-transform"
import type { WorkspaceDocument, WorkspaceQuery } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { inputSize, type SandboxJob } from "./protocol"

export type ScriptComponent = Extract<WorkspaceDocument, { version: 2 }>["components"][number]
export type DisplayValue = string | number | null | undefined

// Only the host knows the original positions. Undefined denotes an unmatched
// lookup, distinct from null in a matched row and from an absent field.
export function projectTransform(component: ScriptComponent, query: WorkspaceQuery, spec: TransformSpec,
    fields: readonly string[], rows: WorkspaceQueryRow[]) {
    if (!transformAllowed(component, query, spec) || rows.length > transformLimits.rows) return
    if (fields[0] !== spec.target || (spec.scope === "value" && fields.length !== 1)
        || new Set(fields).size !== fields.length
        || fields.some((name) => !transformFieldAllowed(component, query, spec.target, name))) return
    const lookup = indexLookupFields(query.fields, query.lookup)
    const inputs: SandboxJob["inputs"] = []
    const positions: number[] = []
    const size = component.type === "metric" || component.type === "detail" ? Math.min(rows.length, 1) : rows.length
    for (let i = 0; i < size; i++) {
        const row = rows[i]
        if (!row || fields.some((field) => !Object.hasOwn(row, field))) return
        if (lookup && fields.some((field) => lookup.aliases.has(field))) {
            if (row[lookup.matchField] !== 0 && row[lookup.matchField] !== 1) return
            if (fields.some((field) => isUnmatched(row, field, lookup))) continue
        }
        // A query output can itself be named "__proto__" or "constructor".
        const item: SandboxJob["inputs"][number] = Object.create(null)
        for (const field of fields) {
            const value = row[field]
            if (!(value === null || typeof value === "boolean"
                || typeof value === "string" || typeof value === "number")) return
            item[field] = value
        }
        positions.push(i)
        inputs.push(item)
    }
    if (inputSize(inputs) > transformLimits.inputBytes) return
    return {
        inputs,
        restore(values: (string | number | null)[]) {
            if (values.length !== positions.length) throw new Error("转换结果行数不符")
            const result = new Array<DisplayValue>(size).fill(undefined)
            positions.forEach((position, i) => { result[position] = values[i] })
            return result
        },
    }
}
