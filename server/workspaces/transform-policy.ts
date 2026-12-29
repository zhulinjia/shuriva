import { directProjection } from "./field-bindings.js"
import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { hasTransforms, transformAllowed, transformFieldAllowed, type TransformSpec } from "../../shared/schemas/browser-transform.js"
import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import type { WorkspaceDocument, WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { datasourceFieldType } from "../datasources/field-capabilities.js"
import { isDateTime, type resolveQueryTable } from "../datasources/query-binding.js"
import { ServiceError } from "../errors.js"
import { columnOrigin } from "./display-binding.js"

type Component = WorkspaceDocument["components"][number]
type Target = Exclude<Component, { type: "placeholder" }>
type Projection = ReturnType<typeof resolveQueryTable>

// The instance switch is separate from protocol support. A disabled instance must
// still be able to read descriptors safely, without granting execution rights.
export function browserTransformsEnabled() {
    return process.env.SHURIVA_BROWSER_TRANSFORMS === "1"
}

export function assertTransformProtocol(document: WorkspaceDocument, negotiated: boolean) {
    if (!negotiated && hasTransforms(document)) {
        throw new ServiceError("conflict", "请刷新页面后使用支持组件脚本的客户端。", "workspace_transform_protocol")
    }
}

export function assertNoTransformCreate(document: WorkspaceDocument, initial?: WorkspaceDocument) {
    if (hasTransforms(document) || (initial && hasTransforms(initial))) {
        throw new ServiceError("invalid_input", "请通过组件脚本的专用入口设置绑定。", "workspace_transform_change")
    }
}

function owners(document: WorkspaceDocument) {
    const entries = new Map<string, Pick<Target, "type" | "queryId" | "transforms">>()
    for (const item of document.components) {
        if ("transforms" in item && item.transforms?.length) {
            entries.set(item.id, { type: item.type, queryId: item.queryId, transforms: item.transforms })
        }
    }
    return entries
}

export function sameTransformBindings(before: WorkspaceDocument, after: WorkspaceDocument) {
    return isDeepStrictEqual(owners(before), owners(after))
}

// A negotiated ordinary write may round-trip the public descriptors only.
// Compare the actual stored revision, including removals and moves between components.
export function assertOrdinaryTransformWrite(before: WorkspaceDocument, after: WorkspaceDocument, negotiated: boolean) {
    if (!hasTransforms(before) && !hasTransforms(after)) return
    assertTransformProtocol(before, negotiated)
    assertTransformProtocol(after, negotiated)
    if (!sameTransformBindings(before, after)) {
        throw new ServiceError("conflict", "组件脚本绑定已变化，请通过专用入口修改。", "workspace_transform_change")
    }
}

function invalidBinding(): never {
    throw new ServiceError("invalid_input", "组件脚本的字段或来源已变化，请检查绑定。", "workspace_transform_binding")
}

// The server resolves lineage from authorized metadata. Neither client field
// names nor a stable alias identify the actual projected column on their own.
export function transformProjection(component: Target, query: WorkspaceQuery, engine: DatasourceEngine, projection: Projection,
    allowed: (field: string) => boolean = () => true) {
    const role = component.type === "chart" ? [component.xField, component.yField]
        : component.type === "table" ? component.rowsFrom
        : component.type === "detail" ? component.rowFrom : component.type === "count" ? "count" : component.field
    const origin = [
        component.id, component.type, role, query.id, engine, query.datasourceId, query.table, query.annotations?.unique === true,
        query.annotations?.dimensions?.map((key) => columnOrigin(query, key, projection)),
    ]
    // A short-lived read retains only the authorized shape. Never keep rows,
    // private conditions, content rules, dictionaries, credentials or source code.
    const common = { id: component.id, title: "", queryId: component.queryId, transforms: component.transforms }
    const target: Target = component.type === "table" ? { ...common, type: "table", columns: component.columns?.map(
        ({ field, hidden }) => ({ field, hidden }),
    ) } : component.type === "chart" ? { ...common, type: "chart", chartType: component.chartType,
        xField: component.xField, yField: component.yField, splitBy: component.splitBy, series: component.series?.map(({ field }) => ({ field })) }
        : component.type === "count" ? { ...common, type: "count" }
        : component.type === "metric" ? { ...common, type: "metric", field: component.field } : { ...common, type: "detail" }
    // A plain direct projection may reorder or omit siblings without changing
    // the target. Keep the full SQL binding for all other expressions.
    const plain = directProjection(query, engine)
    const fields = new Map(projection.outputTable.columns.flatMap(({ name, type }) =>
        allowed(name) && (datasourceFieldType(type, engine) || isDateTime(type)) ? [[name, [type, plain ? [name, query.table, name] : columnOrigin(query, name, projection)]] as const] : []))
    // A count response exposes one aggregate, never the underlying row fields.
    if (component.type === "count") {
        fields.clear()
        if (query.fields.every(allowed)) fields.set("count", ["integer", columnOrigin(query, "count", projection)])
    }
    const { id, datasourceId, table, limit, offset } = query
    const names = component.type === "count" ? ["count"] : query.fields
    return { origin, target, fields, query: { id, datasourceId, operation: query.operation, table, fields: names, limit, offset, filters: [], timeAxis: query.timeAxis } }
}

export function automaticTransformInputs(projection: ReturnType<typeof transformProjection>, target: string,
    scope: TransformSpec["scope"], declared?: TransformSpec["fields"]) {
    const { query, fields, target: component } = projection
    if (declared) {
        if (declared[0] !== target || new Set(declared).size !== declared.length || scope === "value" && declared.length !== 1 ||
            declared.some(field => !fields.has(field) ||
                !transformFieldAllowed(component, query, target, field))) invalidBinding()
        return [...declared]
    }
    if (scope === "value") return [target]
    return [target, ...query.fields.filter((field) => field !== target && fields.has(field)
        && !component.transforms?.some((binding) => binding.target === field)
        && !(component.type === "table" && component.columns?.some((column) => column.field === field && column.hidden)))]
}

export function projectedFingerprint(projection: ReturnType<typeof transformProjection>, spec: TransformSpec) {
    if (!transformAllowed(projection.target, projection.query, spec)) invalidBinding()
    const column = projection.fields.get(spec.target)
    if (!column) invalidBinding()
    // A declared dependency belongs to the approval, even when another script
    // displays that same field. Only its raw authorized projection is an input.
    const inputs = spec.fields && automaticTransformInputs(projection, spec.target, spec.scope, spec.fields)
        .map(name => [name, projection.fields.get(name)])
    return createHash("sha256").update(JSON.stringify([
        ...projection.origin, spec.version, spec.kind, spec.scope, spec.output, spec.target, column,
        ...(inputs ?? []),
    ])).digest("base64url")
}

export function transformFingerprint(
    component: Target, query: WorkspaceQuery, spec: TransformSpec, engine: DatasourceEngine, projection: Projection,
) {
    return projectedFingerprint(transformProjection(component, query, engine, projection), spec)
}

export function validateTransformBindings(component: Target, query: WorkspaceQuery, engine: DatasourceEngine, projection: Projection) {
    if (!component.transforms?.length) return
    const scope = transformProjection(component, query, engine, projection)
    for (const binding of component.transforms) {
        if (binding.bindingFingerprint !== projectedFingerprint(scope, binding)) invalidBinding()
    }
}
