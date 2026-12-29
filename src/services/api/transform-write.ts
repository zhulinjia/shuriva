import type { TransformChange } from "@shared/schemas/transform-edit"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import { workspaceResponseSchema, type StoredWorkspace } from "@shared/schemas/workspace-response"
import { stableDocumentJson } from "@shared/document-json"
import { ApiError, api } from "./http"
import { createWorkspace, getWorkspace } from "./workspaces"

export type ScriptWrite = { change: TransformChange; digest: string; fingerprint?: string }
export type ScriptSubmission = ScriptWrite | ScriptWrite[]
const unclear = () => new ApiError(409, "无法核对脚本保存结果，请先读取当前版本。", "workspace_revision_conflict")

function applyExpected(expected: WorkspaceDocument, actual: StoredWorkspace, { change, digest, fingerprint }: ScriptWrite) {
    const component = expected.components.find((c) => c.id === change.componentId)
    const current = actual.document.components.find((c) => c.id === change.componentId)
    if (!component || !current || component.type === "placeholder" || current.type === "placeholder") return false
    const target = change.action === "apply" ? change.spec.target : change.target
    const bindings = (component.transforms ?? []).filter((b) => b.target !== target)
    if (change.action === "apply") {
        const found = current.transforms?.find((b) => b.target === target)
        if (!found || found.digest !== digest || found.bindingFingerprint !== fingerprint) return false
        bindings.splice(current.transforms!.indexOf(found), 0, { ...change.spec, id: found.id, digest: found.digest, bindingFingerprint: found.bindingFingerprint })
    }
    if (bindings.length) component.transforms = bindings
    else delete component.transforms
    return true
}

function matches(document: WorkspaceDocument, actual: StoredWorkspace, writes: ScriptWrite[]) {
    const expected = structuredClone(document)
    return writes.every(write => applyExpected(expected, actual, write)) &&
        stableDocumentJson(expected) === stableDocumentJson(actual.document)
}

export async function saveTransform(
    saved: StoredWorkspace | null, document: WorkspaceDocument, initial: WorkspaceDocument | undefined,
    write: ScriptSubmission, key: string, draft?: string,
) {
    const writes = Array.isArray(write) ? write : [write]
    const transformChanges = writes.map(item => item.change)
    const create = () => createWorkspace({ document, initialDocument: initial, transformChanges }, key, draft)
    const submit = () => saved ? api("/workspaces/" + encodeURIComponent(saved.id), {
        method: "PUT", body: { revision: saved.revision, document, transformChanges },
        response: { schema: workspaceResponseSchema, message: "无法核对脚本保存结果。" },
    }) : create()
    let result: StoredWorkspace
    let uncertain = false
    try {
        result = await submit()
    } catch (error) {
        if (!(error instanceof ApiError) || (error.status !== 0 && error.status < 500)) throw error
        // Replay only the original idempotent creation. Never retry a write against a saved revision.
        uncertain = true
        result = await (saved ? getWorkspace(saved.id) : create()).catch(() => { throw unclear() })
    }
    const next = (saved?.revision ?? 0) + 1
    if ((saved && result.id !== saved.id) || (result.revision !== next &&
        (uncertain || result.revision !== saved?.revision)) || !matches(document, result, writes)) throw unclear()
    return result
}
