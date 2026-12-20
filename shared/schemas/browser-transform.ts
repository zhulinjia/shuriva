import { z } from "zod"
import { uuidSchema } from "./identifiers.js"
import { identifier, WORKSPACE_QUERY_FIELD_LIMIT } from "./table-query.js"
import type { WorkspaceDocument, WorkspaceQuery } from "./workspace.js"

export const TRANSFORM_HEADER = "x-shuriva-transforms"
// Changing entry semantics invalidates previous approvals and source digests.
export const TRANSFORM_PROTOCOL = "5"
export const transformLimits = {
    sources: 16, sourceBytes: 16_384, documentBytes: 65_536, inputs: WORKSPACE_QUERY_FIELD_LIMIT,
    inputBytes: 524_288, outputBytes: 262_144, textBytes: 4096, rows: 200,
} as const

export const transformSourceSchema = z.string().min(1).max(transformLimits.sourceBytes)
    .refine((text) => text.trim() !== "" && !text.includes("\0") && !/\p{Cs}/u.test(text)
        && new TextEncoder().encode(text).length <= transformLimits.sourceBytes, "请检查脚本内容，最大 16 KiB。")

export const transformDigestSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
export const transformSpecSchema = z.strictObject({
    version: z.literal(1), kind: z.literal("browser-js"), target: identifier,
    scope: z.enum(["value", "row", "page"]),
    output: z.enum(["text", "number"]),
})

export type TransformSpec = z.infer<typeof transformSpecSchema>
export const transformBindingSchema = transformSpecSchema.safeExtend({
    id: uuidSchema, digest: transformDigestSchema, bindingFingerprint: transformDigestSchema,
})
export type TransformBinding = z.infer<typeof transformBindingSchema>
export const transformShape = { transforms: z.array(transformBindingSchema).min(1).max(transformLimits.sources).optional() }

type Component = WorkspaceDocument["components"][number]
export function hasTransforms(document: WorkspaceDocument) {
    return document.components.some((item) => "transforms" in item && item.transforms?.length)
}

export function chartSupportsTransforms(chart: Extract<Component, { type: "chart" }>, query: WorkspaceQuery) {
    return !chart.analysis && (query.timeBucket?.unit ?? "day") === "day" && (!chart.time?.unit || chart.time.unit === "day")
}

// A script grant identifies a fixed projection. A paged time grouping
// whose unit changes with its period does not have a stable output type.
export function stableTransformGrouping(component: Component, query: WorkspaceQuery) {
    if (component.type === "chart") return chartSupportsTransforms(component, query)
    return component.type === "placeholder" || !query.timeBucket || !!query.timeBucket.unit ||
        component.period?.field !== query.timeBucket.field
}

// All projected chart fields may be read. Only supported axes can be transformed.
export function transformOutput(component: Component, field: string) {
    if (component.type === "metric") return field === component.field ? "either" : undefined
    if (component.type === "chart") {
        if (field === component.yField) return "number"
        return field === component.xField && component.chartType !== "scatter" ? "text" : undefined
    }
    if (component.type === "table" || component.type === "detail") return "text"
}

export function transformAllowed(component: Component, query: WorkspaceQuery, spec: TransformSpec): boolean {
    if (component.type === "placeholder" || component.type === "count" || component.queryId !== query.id) return false
    if (!stableTransformGrouping(component, query)) return false
    const { scope, target, output } = spec
    if (scope === "page" && component.type !== "chart" && component.type !== "table") return false
    const expected = transformOutput(component, target)
    if (expected !== "either" && output !== expected) return false
    return transformFieldAllowed(component, query, target, target)
}

// A script only sees raw query outputs. Another script's target never becomes an input.
export function transformFieldAllowed(component: Component, query: WorkspaceQuery, target: string, field: string) {
    if (component.type === "placeholder" || component.type === "count" || component.queryId !== query.id) return false
    if (query.api || !query.fields.includes(field)) return false
    if (field !== target && component.transforms?.some((other) => other.target === field)) return false
    const column = component.type === "table" && component.columns?.find((c) => c.field === field)
    return !column || (!column.hidden && !column.displayPlan)
}

export function transformSpec({ version, kind, target, scope, output }: TransformSpec): TransformSpec {
    return { version, kind, target, scope, output }
}
