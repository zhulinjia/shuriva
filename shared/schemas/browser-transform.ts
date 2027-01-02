import { z } from "zod"
import { DEFAULT_REQUEST_BODY_BYTES } from "../request-limits.js"
import { uuidSchema } from "./identifiers.js"
import { identifier, WORKSPACE_QUERY_FIELD_LIMIT } from "./table-query.js"
import type { WorkspaceDocument, WorkspaceQuery } from "./workspace.js"

export const TRANSFORM_HEADER = "x-shuriva-transforms"
// Changing entry semantics invalidates previous approvals and source digests.
export const TRANSFORM_PROTOCOL = "6"
const outputBytes = 262_144
export const transformLimits = {
    sourceBytes: DEFAULT_REQUEST_BODY_BYTES, inputs: WORKSPACE_QUERY_FIELD_LIMIT,
    inputBytes: 524_288, outputBytes, textBytes: outputBytes, rows: 200,
} as const

export const transformSourceSchema = z.string().min(1).max(transformLimits.sourceBytes)
    .refine((text) => text.trim() !== "" && !text.includes("\0") && !/\p{Cs}/u.test(text)
        && new TextEncoder().encode(text).length <= transformLimits.sourceBytes, "请检查脚本内容及请求大小。")

export const transformDigestSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
export const transformSpecSchema = z.strictObject({
    version: z.literal(1), kind: z.literal("browser-js"), target: identifier,
    scope: z.enum(["value", "row", "page"]),
    output: z.enum(["text", "number"]),
    fields: z.array(identifier).min(1).max(transformLimits.inputs).optional(),
    lookup: z.literal(true).optional(),
}).refine(({ fields, scope, target }) => !fields || fields[0] === target &&
    new Set(fields).size === fields.length && (scope !== "value" || fields.length === 1),
    "输入第一项须为目标字段，不能重复或超出读取范围。")

export type TransformSpec = z.infer<typeof transformSpecSchema>
export const transformBindingSchema = transformSpecSchema.safeExtend({
    id: uuidSchema, digest: transformDigestSchema, bindingFingerprint: transformDigestSchema,
})
export type TransformBinding = z.infer<typeof transformBindingSchema>
export const transformShape = { transforms: z.array(transformBindingSchema).min(1).optional() }

type Component = WorkspaceDocument["components"][number]
type TransformQuery = Pick<WorkspaceQuery, "id" | "fields">
export function hasTransforms(document: WorkspaceDocument) {
    return document.components.some((item) => "transforms" in item && item.transforms?.length)
}

// Scripts supply labels only. Numerical axes, grouping and comparisons continue
// to use the original data, independently of a script's declared return type.
export function transformOutput(component: Component, field: string) {
    if (component.type === "count") return field === "count" ? "either" : undefined
    if (component.type === "metric") return field === component.field ? "either" : undefined
    if (component.type === "chart") {
        return field === component.yField || field === component.xField || field === component.splitBy ||
            component.series?.some(series => series.field === field) ? "either" : undefined
    }
    if (component.type === "table" || component.type === "detail") return "text"
}

export function transformAllowed(component: Component, query: TransformQuery, spec: TransformSpec): boolean {
    if (component.type === "placeholder" || component.queryId !== query.id) return false
    const { target, output } = spec
    const expected = transformOutput(component, target)
    if (expected !== "either" && output !== expected) return false
    return (spec.fields ?? [target]).every(field => transformFieldAllowed(component, query, target, field))
}

// Two independent bindings may consume the same authorized raw projection.
export function transformFieldAllowed(component: Component, query: TransformQuery, _target: string, field: string) {
    if (component.type === "placeholder" || component.queryId !== query.id) return false
    if (component.type === "count") return field === "count"
    if (!query.fields.includes(field)) return false
    const column = component.type === "table" && component.columns?.find((c) => c.field === field)
    return !column || !column.hidden
}

export function transformSpec({ version, kind, target, scope, output, fields, lookup }: TransformSpec): TransformSpec {
    return { version, kind, target, scope, output, ...(fields && { fields }), ...(lookup && { lookup }) }
}
