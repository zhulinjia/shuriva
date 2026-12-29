import { useDraftLog } from "./draft-log"
import { privateKey, transformScheduler } from "./runtime/transforms/runtime"
import { saveTransform, type ScriptSubmission } from "@/services/api/transform-write"
import { useRef, useState } from "react"
import { replaceEqualDeep, useMutation, useQueryClient } from "@tanstack/react-query"
import type { HistoryAction, HistoryDirection } from "@shared/schemas/workspace-requests"
import type { StoredWorkspace } from "@shared/schemas/workspace-response"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import { ApiError } from "@/services/api/http"
import { createWorkspace, getWorkspace, restoreWorkspace, updateWorkspace } from "@/services/api/workspaces"
import { useCreateOperation } from "../use-create-operation"
import { workspaceCreateBody } from "./workspace-create-body"
import { workspaceListQuery } from "../queries"

export type OnEditSaved = (workspace: StoredWorkspace) => void
export type TransformRestore = { transformMode?: "pause" | "enable"; transformLeases?: string[] }
type SaveInput = { document: WorkspaceDocument; automatic: boolean; onEditSaved?: OnEditSaved; taskReceipt?: string }
    | (TransformRestore & { history: HistoryDirection; confirmBindings?: true })
    | (TransformRestore & { history: "restore"; targetRevision: number; confirmBindings?: true })
export type OnWorkspaceRestored = (document: WorkspaceDocument, direction?: HistoryAction) => void

function bindingRefused(error: Error | null) {
    return error instanceof ApiError && (error.code === "workspace_source_changed" || error.code === "workspace_field_unavailable")
}

function rejectedProgress(error: Error | null) {
    return error instanceof ApiError && (error.code === "workspace_progress_expired" || error.code === "workspace_progress_full")
}

function rejectedDraft(error: Error | null) {
    if (!(error instanceof ApiError)) return false
    if (rejectedProgress(error)) return true
    if (bindingRefused(error)) return error.status === 400 || error.status === 409
    return (error.status === 400 || error.status === 422) && (error.code === "invalid_input" || error.code?.startsWith("workspace_invalid_"))
}

function saveFailure(error: Error | null, hasSavedVersion: boolean, direction?: HistoryAction) {
    const review = direction && error instanceof ApiError && (error.code === "workspace_history_review" || error.code === "workspace_transform_review")
        ? { direction, script: error.code === "workspace_transform_review", message: error.message } : undefined
    const conflict = hasSavedVersion && error instanceof ApiError && error.status === 409 && error.code === "workspace_revision_conflict"
    let saveError: string | null = null
    if (conflict) saveError = direction
        ? "工作台已在其他设备更新，请读取当前版本后再操作。"
        : "工作台已在其他设备更新。草稿已保留，读取当前版本后可以比较变更并重新保存。"
    else if (review) saveError = null
    else if (error instanceof ApiError && (error.code === "workspace_save_unknown" || error.status >= 400 && error.status < 500)) saveError = error.message
    else if (error) saveError = direction ? "无法确认恢复结果，请重试或刷新工作台。" : "保存失败，草稿已保留，请重试。"
    return { conflict, review, saveError }
}

function useDraftState(
    stored: StoredWorkspace | null,
    initialDocument: WorkspaceDocument | undefined,
    onSaved: (workspace: StoredWorkspace) => void,
) {
    // The create response can arrive one render before the router publishes its ID.
    // Keep the same committed revision during that hand-off, including the editor scope.
    const [created, setCreated] = useState<StoredWorkspace | null>(null)
    if (created && stored) setCreated(null)
    const saved = stored ?? created
    const client = useQueryClient()
    const [localRevision, bumpRevision] = useState(0)
    // Keep the rendered bindings stable across a title edit, including the selected parent row.
    const [previewDocument, setPreviewDocument] = useState(saved?.document ?? initialDocument ?? null)
    const [titleOverride, setTitleOverride] = useState<string>()
    const draft = previewDocument && titleOverride && titleOverride !== previewDocument.title
        ? { ...previewDocument, title: titleOverride }
        : previewDocument
    const [requiresOverwrite, setRequiresOverwrite] = useState(false)
    const dirty = draft !== null && draft !== saved?.document && JSON.stringify(draft) !== JSON.stringify(saved?.document ?? null)

    const { id: draftId } = useDraftLog()
    const creation = useCreateOperation()
    // Keep the same body and idempotency key on retry even if the subsequent response is lost.
    const initialBindingRejected = useRef(false)
    const initialDocumentRejected = useRef(false)
    const [unresolvedCreate, setUnresolvedCreate] = useState(false)
    const scriptLock = useRef(false)
    const [writing, setWriting] = useState(false)
    const [writeError, setWriteError] = useState<Error | null>(null)
    const save = useMutation({
        networkMode: "always",
        retry: false,
        mutationFn: (input: SaveInput) => {
            if ("history" in input) {
                if (!saved) throw new Error("Cannot restore an unsaved workspace")
                return restoreWorkspace(saved.id, { revision: saved.revision, ...input })
            }
            const { document } = input
            if (saved) return updateWorkspace(saved, document, input.taskReceipt)
            const create = workspaceCreateBody(initialDocumentRejected.current ? undefined : initialDocument, document, initialBindingRejected.current)
            const body = input.taskReceipt ? { ...("document" in create ? create : { document }), taskReceipt: input.taskReceipt } : create
            return createWorkspace(body, creation.key(body), draftId)
        },
        onError: (error, input) => {
            if (!saved) {
                creation.failed(error)
                // A subsequent validation error cannot disprove a previous lost acknowledgement.
                if (!(error instanceof ApiError) || !error.status || error.status >= 500 || error.status === 408) setUnresolvedCreate(true)
                if (!unresolvedCreate && rejectedDraft(error)) {
                    if ("document" in input && input.document === initialDocument) initialDocumentRejected.current = true
                    if (bindingRefused(error)) initialBindingRejected.current = true
                }
            }
        },
        onSuccess: () => { void client.invalidateQueries({ queryKey: workspaceListQuery.queryKey }) },
    })
    const refresh = useMutation({
        networkMode: "always",
        mutationFn: getWorkspace,
        onSuccess: () => { void client.invalidateQueries({ queryKey: workspaceListQuery.queryKey }) },
    })
    const direction = save.variables && "history" in save.variables ? save.variables.history : undefined
    const createUncertain = !saved && !!writeError
    const correctableDraft = !saved && !writeError && !unresolvedCreate && rejectedDraft(save.error)
    const failure = saveFailure(writeError ?? save.error, !!saved, direction)
    const { conflict, review } = failure
    const pendingEdit = !writeError && save.variables && "document" in save.variables &&
        save.variables.document === draft && save.variables.onEditSaved
    const saveError = pendingEdit && failure.saveError ? "助手已生成修改草稿。" + failure.saveError : failure.saveError
    const uncertain = !saved && unresolvedCreate && !writeError && save.isError

    function replaceDraft(document: WorkspaceDocument) {
        bumpRevision((revision) => revision + 1)
        setTitleOverride(undefined)
        setPreviewDocument(document)
    }

    return {
        draftId, draft, dirty, saved, setCreated, initialDocument, previewDocument, localRevision,
        requiresOverwrite, setRequiresOverwrite, replaceDraft, bumpRevision, setTitleOverride,
        creation, client, scriptLock, writing, setWriting, writeError, setWriteError, onSaved,
        save, refresh, createUncertain, correctableDraft, conflict, review, direction,
        saveError: uncertain ? "首次保存结果尚未确认，草稿已保留。请重试原保存操作，避免重复创建。" : saveError,
    }
}

type DraftState = ReturnType<typeof useDraftState>

function persist(state: DraftState, input: SaveInput, onRestored?: OnWorkspaceRestored) {
    const {
        createUncertain, scriptLock, save, refresh, conflict, setWriteError, dirty, requiresOverwrite, saved,
        creation, setCreated, replaceDraft, setRequiresOverwrite, onSaved,
    } = state
    if (createUncertain || scriptLock.current || save.isPending || refresh.isPending || conflict) return
    setWriteError(null)
    if ("history" in input) {
        if (dirty || requiresOverwrite || !saved) return
        if (input.history !== "restore" && !saved.history?.[input.history]) return
    } else if (input.automatic && requiresOverwrite) return
    save.mutate(input, {
        onSuccess(workspace) {
            if ("history" in input && input.transformMode === "enable") {
                for (const c of workspace.document.components) {
                    if ("transforms" in c) for (const binding of c.transforms ?? []) {
                        transformScheduler().resume(privateKey(workspace.id, c.id, binding.digest))
                    }
                }
            }
            creation.complete()
            if (!saved) setCreated(workspace)
            replaceDraft(workspace.document)
            setRequiresOverwrite(false)
            onSaved(workspace)
            if ("history" in input) onRestored?.(workspace.document, input.history)
            else input.onEditSaved?.(workspace)
        },
    })
}

async function commitScript(state: DraftState, write: ScriptSubmission) {
    const {
        createUncertain, draft, saved, scriptLock, save, refresh, conflict, requiresOverwrite, review, setWriting,
        setWriteError, creation, initialDocument, setCreated, replaceDraft, onSaved, client,
    } = state
    if (createUncertain || !draft || scriptLock.current || save.isPending || refresh.isPending || conflict || requiresOverwrite || !!review) {
        throw new Error("请先完成当前修改。")
    }
    scriptLock.current = true
    setWriting(true)
    setWriteError(null)
    try {
        // Keep source and trial tokens out of mutation caches and operation identities.
        const keys = (Array.isArray(write) ? write : [write]).map(({ digest, change }) => [change.componentId, digest])
        const key = creation.key({ document: draft, scripts: keys })
        const result = await saveTransform(saved, draft, initialDocument, write, key, state.draftId)
        creation.complete()
        if (!saved) setCreated(result)
        replaceDraft(result.document)
        save.reset()
        onSaved(result)
        void client.invalidateQueries({ queryKey: workspaceListQuery.queryKey })
    } catch (error) {
        if (error instanceof ApiError && error.code === "workspace_revision_conflict") {
            setWriteError(error)
            void client.invalidateQueries({ queryKey: workspaceListQuery.queryKey })
        }
        throw error
    } finally {
        setWriting(false)
        scriptLock.current = false
    }
}

function historyCommands(state: DraftState) {
    const {
        save, refresh, dirty, saved, review, direction, conflict, writeError, setWriteError,
        draft, replaceDraft, setRequiresOverwrite, onSaved,
    } = state
    return {
        autoSaved: save.isSuccess && ("history" in save.variables || save.variables.automatic) && !dirty,
        savedId: saved?.id,
        revision: saved?.revision,
        history: saved?.history,
        direction,
        review,
        cancelReview: save.reset,
        moveHistory(history: HistoryDirection, onRestored: OnWorkspaceRestored) {
            persist(state, { history }, onRestored)
        },
        restoreVersion(targetRevision: number, onRestored: OnWorkspaceRestored, options?: TransformRestore) {
            persist(state, { history: "restore", targetRevision, ...options }, onRestored)
        },
        confirmHistory(onRestored: OnWorkspaceRestored) {
            if (review && save.variables && "history" in save.variables) {
                persist(state, { ...save.variables, ...(review.script ? { transformMode: "pause" as const } : { confirmBindings: true as const }) }, onRestored)
            }
        },
        refreshing: refresh.isPending,
        refreshFailed: refresh.isError,
        readLatest(onRestored: OnWorkspaceRestored, staleHistory = false) {
            if (!saved || refresh.isPending || save.isPending || (!conflict && !staleHistory) || (staleHistory && dirty)) return
            const syncHistory = !!direction || staleHistory || !!writeError
            refresh.mutate(saved.id, {
                onSuccess(workspace) {
                    setWriteError(null)
                    const matchesDraft = JSON.stringify(workspace.document) === JSON.stringify(draft)
                    if (matchesDraft || syncHistory) replaceDraft(workspace.document)
                    if (syncHistory) onRestored(workspace.document)
                    setRequiresOverwrite(!matchesDraft && !syncHistory)
                    save.reset()
                    onSaved(workspace)
                },
            })
        },
    }
}

export function useWorkspaceDraft(
    stored: StoredWorkspace | null,
    initialDocument: WorkspaceDocument | undefined,
    onSaved: (workspace: StoredWorkspace) => void,
    initialReceipt?: string,
) {
    const state = useDraftState(stored, initialDocument, onSaved)
    const {
        draft, dirty, saved, previewDocument, localRevision, requiresOverwrite, setRequiresOverwrite,
        conflict, review, createUncertain, saveError, correctableDraft, save, refresh, writing,
        bumpRevision, setTitleOverride, replaceDraft,
    } = state
    return {
        draft,
        previewSaved: saved,
        // An automatic save advances the baseline. Keep displaying the last
        // committed bindings until it settles instead of racing a draft read
        // against that same revision. A failed save still exposes the draft.
        previewDocument: saved && (!dirty || save.isPending && "document" in save.variables && save.variables.automatic)
            ? saved.document : previewDocument,
        localRevision,
        dirty,
        requiresOverwrite,
        conflict,
        // Resolve a stale revision or an uncertain create before accepting another document.
        editingLocked: !!review || conflict || requiresOverwrite || (!saved && !!saveError && !correctableDraft),
        createUncertain,
        saveError: createUncertain ? "未能核对首次保存的回执。请返回工作台列表确认保存结果，避免重复创建。"
            : correctableDraft ? saveError + " 首次保存未完成，可继续调整草稿。" : saveError,
        saving: save.isPending || writing,
        commitScript: (write: ScriptSubmission) => commitScript(state, write),
        ...historyCommands(state),
        rename(title: string) {
            if (!draft || title === draft.title || save.isPending || refresh.isPending) return
            bumpRevision((revision) => revision + 1)
            setTitleOverride(title)
            persist(state, { document: { ...draft, title }, automatic: true })
        },
        applyEdit(document: WorkspaceDocument, onEditSaved?: OnEditSaved, taskReceipt?: string) {
            const next = replaceEqualDeep(draft, document)
            if (next === draft) return false
            replaceDraft(next)
            persist(state, { document: next, automatic: true, onEditSaved, taskReceipt })
            return true
        },
        saveDraft() {
            if (!draft || !dirty) return
            // Retain the original assistant receipt only when retrying the exact
            // same immutable draft. A manual change or another proposal supersedes it.
            const pending = save.isError && save.variables && "document" in save.variables ? save.variables : undefined
            const onEditSaved = pending?.document === draft ? pending.onEditSaved : undefined
            const taskReceipt = rejectedProgress(save.error) ? undefined : pending?.document === draft ? pending.taskReceipt
                : !saved && draft === initialDocument ? initialReceipt : undefined
            persist(state, { document: draft, automatic: false, onEditSaved, taskReceipt })
        },
        restore() {
            if (!saved || conflict) return
            replaceDraft(saved.document)
            setRequiresOverwrite(false)
            save.reset()
            refresh.reset()
        },
    }
}
