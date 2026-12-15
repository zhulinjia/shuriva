import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { transformLimits, transformSpec, type TransformBinding } from "../../shared/schemas/browser-transform.js"
import type { TransformChange } from "../../shared/schemas/transform-edit.js"
import { workspaceV2DocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { ServiceError } from "../errors.js"
import { DEFAULT_REQUEST_BODY_BYTES } from "../request-limits.js"
import type { TransformStore } from "./transform-store.js"

export type ApplyTransform = Extract<TransformChange, { action: "apply" }>
export type TransformWrite = {
    document: WorkspaceDocument
    recheck?: Set<string>
    validate: () => void
    commit: (workspaceId: string) => (() => void) | undefined
}

export function transformBindings(document: WorkspaceDocument): TransformBinding[] {
    return document.version === 2 ? document.components.flatMap((item) => "transforms" in item ? item.transforms ?? [] : []) : []
}

function conflict(): never {
    throw new ServiceError("conflict", "请基于当前工作台单独修改组件脚本。", "workspace_transform_change")
}

// The request carries the unmodified workspace. Only this function can turn
// confirmed trial evidence into a persisted descriptor and replace a display plan.
export function editTransforms(input: WorkspaceDocument, changes: TransformChange[], authorize: (
    change: ApplyTransform, prior?: TransformBinding,
) => { digest: string; fingerprint: string }) {
    if (input.version !== 2 || !changes.length) conflict()
    const document = structuredClone(input)
    const removed: TransformBinding[] = []
    const recheck = new Set<string>()
    let applied: TransformBinding | undefined
    for (const change of changes) {
        const component = document.components.find((item) => item.id === change.componentId)
        if (!component || component.type === "placeholder" || component.type === "count") conflict()
        recheck.add(component.queryId)
        const target = change.action === "apply" ? change.spec.target : change.target
        const bindings = component.transforms ?? []
        const prior = bindings.find((item) => item.target === target)
        if (change.action === "remove") {
            if (!prior || prior.digest !== change.digest) conflict()
            removed.push(prior)
            bindings.splice(bindings.indexOf(prior), 1)
            if (!bindings.length) delete component.transforms
            continue
        }
        if (changes.length !== 1 || (prior?.digest ?? null) !== change.priorDigest) conflict()
        const { digest, fingerprint } = authorize(change, prior)
        applied = { ...transformSpec(change.spec), id: prior?.id ?? randomUUID(), digest, bindingFingerprint: fingerprint }
        if (prior) bindings[bindings.indexOf(prior)] = applied
        else bindings.push(applied)
        component.transforms = bindings
        if (component.type === "table" && component.columns) {
            const column = component.columns.find((item) => item.field === target)
            if (column?.displayPlan) {
                delete column.displayPlan
                const { field: _field, ...settings } = column
                if (!Object.values(settings).some((item) => item !== undefined)) {
                    component.columns.splice(component.columns.indexOf(column), 1)
                    if (!component.columns.length) delete component.columns
                }
            }
        }
    }
    const parsed = workspaceV2DocumentSchema.safeParse(document)
    if (!parsed.success || Buffer.byteLength(JSON.stringify(parsed.data)) > DEFAULT_REQUEST_BODY_BYTES) {
        throw new ServiceError("invalid_input", "请检查组件脚本的目标、输入字段和数量限制。", "workspace_transform_binding")
    }
    return { document: parsed.data, removed, applied, recheck }
}

export function assertTransformBaseline(document: WorkspaceDocument, saved?: WorkspaceDocument) {
    if (saved && !isDeepStrictEqual(document, saved)) conflict()
}

export function verifySources(scripts: TransformStore, workspaceId: string, bindings: TransformBinding[]) {
    let total = 0
    for (const binding of bindings) {
        total += Buffer.byteLength(scripts.source(workspaceId, binding))
        if (total > transformLimits.documentBytes) {
            throw new ServiceError("invalid_input", "单个工作台的组件脚本合计不能超过 64 KiB。", "workspace_transform_limit")
        }
    }
}
