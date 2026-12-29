import { transformAllowed, transformFieldAllowed, transformLimits, type TransformSpec } from "@shared/schemas/browser-transform"
import type { WorkspaceDocument, WorkspaceQuery } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import type { TransformValue } from "@shared/transform-result"
import { recordInputs } from "@/components/workspace-blocks/records/derived"
import { derivedInputs, type chartFrame } from "@/components/workspace-blocks/chart/derived"
import { inputSize, measure, type SandboxJob } from "./protocol"

export type ScriptComponent = WorkspaceDocument["components"][number]
export type DisplayValue = TransformValue | undefined

// Expose only selected values to the isolated runtime.
export function projectTransform(component: ScriptComponent, query: WorkspaceQuery, spec: TransformSpec,
    fields: readonly string[], rows: WorkspaceQueryRow[], frame?: ReturnType<typeof chartFrame>) {
    if (!transformAllowed(component, query, spec)) return
    if (spec.fields && (fields.length !== spec.fields.length || spec.fields.some((name, i) => fields[i] !== name))) return
    if (fields[0] !== spec.target || (spec.scope === "value" && fields.length !== 1)
        || new Set(fields).size !== fields.length
        || fields.some((name) => !transformFieldAllowed(component, query, spec.target, name))) return
    const inputs: SandboxJob["inputs"] = []
    const positions: number[] = []
    const size = component.type === "metric" || component.type === "count" || component.type === "detail" ? Math.min(rows.length, 1) : rows.length
    for (let i = 0; i < size; i++) {
        const row = rows[i]
        if (!row || fields.some((field) => !Object.hasOwn(row, field))) return
        // A query output can itself be named "__proto__" or "constructor".
        const item: SandboxJob["inputs"][number] = Object.create(null)
        for (const field of fields) {
            const value = row[field]
            if (value !== null && typeof value !== "boolean" && typeof value !== "string" && typeof value !== "number") return
            if (typeof value === "number" && !Number.isFinite(measure(value, transformLimits.inputBytes))) return
            item[field] = value
        }
        positions.push(i)
        inputs.push(item)
    }
    if (spec.scope === "page" && inputSize(inputs) > transformLimits.inputBytes) return
    const derived = spec.scope !== "value" ? []
        : component.type === "chart" ? derivedInputs(component, query, rows, spec.target, frame)
            : component.type === "table" ? recordInputs(component.recordView, rows, spec.target) : []
    const numeric = derived.length && inputs.every(row => row[spec.target] === null || typeof row[spec.target] === "number")
    for (const raw of derived) {
        const number = Number(raw)
        inputs.push({ [spec.target]: numeric && String(number) === raw &&
            Number.isFinite(measure(number, transformLimits.inputBytes)) ? number : raw })
    }
    return {
        inputs,
        labels(values: TransformValue[]) {
            if (derived.length) return new Map(derived.map((raw, index) => [raw, values[size + index]!]))
        },
        restore(values: TransformValue[]) {
            if (values.length !== inputs.length) throw new Error("转换结果行数不符")
            const result = new Array<DisplayValue>(size).fill(undefined)
            positions.forEach((position, i) => { result[position] = values[i] })
            return result
        },
    }
}
