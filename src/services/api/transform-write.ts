import type { TransformChange } from "@shared/schemas/transform-edit"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import { workspaceResponseSchema, type StoredWorkspace } from "@shared/schemas/workspace-response"
import { displayChanges, comparableDisplayDocument } from "@shared/display-plan/document"
import { ApiError, api } from "./http"
import { createWorkspace, getWorkspace } from "./workspaces"

export type ScriptWrite = { change: TransformChange; digest: string; fingerprint?: string }
const unclear = () => new ApiError(409, "无法核对脚本保存结果，请先读取当前版本。", "workspace_revision_conflict")

function matches(document: WorkspaceDocument, actual: StoredWorkspace, { change, digest, fingerprint }: ScriptWrite) {
    if (document.version !== 2 || actual.document.version !== 2) return false
    const expected = structuredClone(document)
    const component = expected.components.find((c) => c.id === change.componentId)
    const current = actual.document.components.find((c) => c.id === change.componentId)
    if (!component || !current || component.type === "placeholder" || component.type === "count" ||
        current.type === "placeholder" || current.type === "count") return false
    const target = change.action === "apply" ? change.spec.target : change.target
    const bindings = (component.transforms ?? []).filter((b) => b.target !== target)
    if (change.action === "apply") {
        const found = current.transforms?.find((b) => b.target === target)
        if (!found || found.digest !== digest || found.bindingFingerprint !== fingerprint) return false
        if (component.type === "table") {
            const column = component.columns?.find((c) => c.field === target)
            if (column?.displayPlan && component.columns) {
                delete column.displayPlan
                if (!Object.entries(column).some(([name, value]) => name !== "field" && value !== undefined)) {
                    component.columns.splice(component.columns.indexOf(column), 1)
                    if (!component.columns.length) delete component.columns
                }
            }
        }
        bindings.splice(current.transforms!.indexOf(found), 0, { ...found, ...change.spec })
    }
    if (bindings.length) component.transforms = bindings
    else delete component.transforms
    return comparableDisplayDocument(expected) === comparableDisplayDocument(actual.document)
}

export async function saveTransform(
    saved: StoredWorkspace | null, document: WorkspaceDocument, initial: WorkspaceDocument | undefined,
    write: ScriptWrite, key: string,
) {
    const transformChanges = [write.change]
    const create = () => createWorkspace({ document, initialDocument: initial, transformChanges }, key)
    const submit = () => saved ? api("/workspaces/" + encodeURIComponent(saved.id), {
        method: "PUT", body: { revision: saved.revision, document, displayChanges: displayChanges(saved.document, document), transformChanges },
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
        (uncertain || result.revision !== saved?.revision)) || !matches(document, result, write)) throw unclear()
    return result
}
