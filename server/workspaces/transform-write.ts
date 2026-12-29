import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { transformSpec, type TransformBinding } from "../../shared/schemas/browser-transform.js"
import type { TransformChange } from "../../shared/schemas/transform-edit.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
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
    return document.components.flatMap((item) => "transforms" in item ? item.transforms ?? [] : [])
}

function conflict(): never {
    throw new ServiceError("conflict", "组件脚本目标重复或绑定已变化，请重新核对当前工作台。", "workspace_transform_change")
}

// The request carries the unmodified workspace. Only this function can turn
// confirmed trial evidence into a persisted descriptor.
export function editTransforms<T extends { digest: string; fingerprint: string }>(
    input: WorkspaceDocument, changes: TransformChange[], authorize: (change: ApplyTransform, prior?: TransformBinding) => T,
) {
    if (!changes.length) conflict()
    const document = structuredClone(input)
    const removed: TransformBinding[] = []
    const recheck = new Set<string>()
    const applied: { input: ApplyTransform; prior?: TransformBinding; binding: TransformBinding; evidence: T }[] = []
    const seen = new Set<string>()
    for (const change of changes) {
        const component = document.components.find((item) => item.id === change.componentId)
        if (!component || component.type === "placeholder") conflict()
        recheck.add(component.queryId)
        const target = change.action === "apply" ? change.spec.target : change.target
        const key = JSON.stringify([component.id, target])
        if (seen.has(key)) conflict()
        seen.add(key)
        const bindings = component.transforms ?? []
        const prior = bindings.find((item) => item.target === target)
        if (change.action === "remove") {
            if (!prior || prior.digest !== change.digest) conflict()
            removed.push(prior)
            bindings.splice(bindings.indexOf(prior), 1)
            if (!bindings.length) delete component.transforms
            continue
        }
        if ((prior?.digest ?? null) !== change.priorDigest) conflict()
        const evidence = authorize(change, prior)
        const binding = { ...transformSpec(change.spec), id: prior?.id ?? randomUUID(),
            digest: evidence.digest, bindingFingerprint: evidence.fingerprint }
        applied.push({ input: change, prior, binding, evidence })
        if (prior) bindings[bindings.indexOf(prior)] = binding
        else bindings.push(binding)
        component.transforms = bindings
    }
    const parsed = workspaceDocumentSchema.safeParse(document)
    if (!parsed.success || Buffer.byteLength(JSON.stringify(parsed.data)) > DEFAULT_REQUEST_BODY_BYTES) {
        throw new ServiceError("invalid_input", "请检查组件脚本的输入、目标和工作台文档大小。", "workspace_transform_binding")
    }
    return { document: parsed.data, removed, applied, recheck }
}

export function assertTransformBaseline(document: WorkspaceDocument, saved?: WorkspaceDocument) {
    if (saved && !isDeepStrictEqual(document, saved)) conflict()
}

export function verifySources(scripts: TransformStore, workspaceId: string, bindings: TransformBinding[]) {
    // Each sealed payload is checked against its own binding, including on restore.
    for (const binding of bindings) scripts.source(workspaceId, binding)
}
