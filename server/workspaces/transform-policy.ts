import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { hasTransforms, transformAllowed, type TransformSpec } from "../../shared/schemas/browser-transform.js"
import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import type { WorkspaceDocument, WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { datasourceFieldType } from "../datasources/field-capabilities.js"
import { isDateTime, type resolveQueryTable } from "../datasources/query-binding.js"
import { ServiceError } from "../errors.js"
import { columnOrigin } from "./display-binding.js"

type Component = Extract<WorkspaceDocument, { version: 2 }>["components"][number]
type Target = Exclude<Component, { type: "placeholder" | "count" }>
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
    if (document.version === 2) for (const item of document.components) {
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
    allowed: (field: string) => boolean = () => true, lockedTargets: ReadonlySet<string> = new Set()) {
    const role = component.type === "chart" ? [component.xField, component.yField]
        : component.type === "table" ? component.rowsFrom
        : component.type === "detail" ? component.rowFrom : component.field
    const origin = [
        component.id, component.type, role, query.id, engine, query.datasourceId, query.table, query.distinct === true,
        query.groupBy?.map((key) => columnOrigin(query, key, projection)),
    ]
    // A short-lived read retains only the authorized shape. Never keep rows,
    // private conditions, content rules, dictionaries, credentials or source code.
    const common = { id: component.id, title: "", queryId: component.queryId, transforms: component.transforms }
    const display = new Set(component.type === "table" ? component.columns?.filter((column) => column.displayPlan).map(({ field }) => field) : [])
    const target: Target = component.type === "table" ? { ...common, type: "table", columns: component.columns?.map(
        ({ field, hidden }) => ({ field, hidden }),
    ) } : component.type === "chart" ? { ...common, type: "chart", chartType: component.chartType,
        xField: component.xField, yField: component.yField }
        : component.type === "metric" ? { ...common, type: "metric", field: component.field } : { ...common, type: "detail" }
    const fields = new Map(projection.outputTable.columns.flatMap(({ name, type }) =>
        allowed(name) && (datasourceFieldType(type, engine) || isDateTime(type)) ? [[name, [type, columnOrigin(query, name, projection)]] as const] : []))
    const { id, datasourceId, table, fields: names, limit, offset } = query
    return { origin, target, fields, display, lockedTargets, query: { id, datasourceId, table, fields: names, limit, offset, filters: [] } }
}

export function automaticTransformInputs(projection: ReturnType<typeof transformProjection>, target: string, scope: TransformSpec["scope"]) {
    if (scope === "value") return [target]
    const { query, fields, display, target: component } = projection
    return [target, ...query.fields.filter((field) => field !== target && fields.has(field) && !display.has(field)
        && !component.transforms?.some((binding) => binding.target === field)
        && !(component.type === "table" && component.columns?.some((column) => column.field === field && column.hidden)))]
}

export function projectedFingerprint(projection: ReturnType<typeof transformProjection>, spec: TransformSpec, replacing = false) {
    if (projection.lockedTargets.has(spec.target) || !transformAllowed(projection.target, projection.query, spec)) invalidBinding()
    const column = projection.fields.get(spec.target)
    if (!column || (!replacing && projection.display.has(spec.target))) invalidBinding()
    // The first positional key is the canonical target in sealed v1 fingerprints.
    // Sibling outputs belong to the read, never to the persistent identity.
    return createHash("sha256").update(JSON.stringify([
        ...projection.origin, spec.version, spec.kind, spec.scope, spec.output, spec.target, [["v1", ...column]],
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
