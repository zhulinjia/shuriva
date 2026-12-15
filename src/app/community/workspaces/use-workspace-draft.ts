import { useState } from "react"
import { replaceEqualDeep, useMutation, useQueryClient } from "@tanstack/react-query"
import type { HistoryAction, HistoryDirection } from "@shared/schemas/workspace-requests"
import type { StoredWorkspace } from "@shared/schemas/workspace-response"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import { ApiError } from "@/services/api/http"
import { createWorkspace, getWorkspace, restoreWorkspace, updateWorkspace } from "@/services/api/workspaces"
import { useCreateOperation } from "../use-create-operation"
import { workspaceListQuery } from "../queries"

type SaveInput = { document: WorkspaceDocument; automatic: boolean }
    | { history: HistoryDirection; confirmBindings?: true }
    | { history: "restore"; targetRevision: number; confirmBindings?: true }
export type OnWorkspaceRestored = (document: WorkspaceDocument, direction?: HistoryAction) => void

function saveFailure(error: Error | null, hasSavedVersion: boolean, direction?: HistoryAction) {
    const review = direction && error instanceof ApiError && error.code === "workspace_history_review"
        ? { direction, message: error.message } : undefined
    const conflict = hasSavedVersion && error instanceof ApiError && error.status === 409 && error.code === "workspace_revision_conflict"
    let saveError: string | null = null
    if (conflict) saveError = direction
        ? "工作台已在其他设备更新，请读取当前版本后再操作。"
        : "工作台已在其他设备更新。草稿已保留，读取当前版本后可以比较变更并重新保存。"
    else if (review) saveError = null
    else if (error instanceof ApiError && error.status >= 400 && error.status < 500) saveError = error.message
    else if (error) saveError = direction ? "无法确认恢复结果，请重试或刷新工作台。" : "保存失败，草稿已保留，请重试。"
    return { conflict, review, saveError }
}

export function useWorkspaceDraft(
    saved: StoredWorkspace | null,
    initialDocument: WorkspaceDocument | undefined,
    onSaved: (workspace: StoredWorkspace) => void,
) {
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

    const creation = useCreateOperation()
    const save = useMutation({
        networkMode: "always",
        retry: false,
        mutationFn: (input: SaveInput) => {
            if ("history" in input) {
                if (!saved) throw new Error("Cannot restore an unsaved workspace")
                return restoreWorkspace(saved.id, { revision: saved.revision, ...input })
            }
            const { document } = input
            if (saved) return updateWorkspace(saved, document)
            const body = initialDocument && initialDocument !== document ? { document, initialDocument } : document
            return createWorkspace(body, creation.key(body))
        },
        onError: (error) => { if (!saved) creation.failed(error) },
        onSuccess: () => { void client.invalidateQueries({ queryKey: workspaceListQuery.queryKey }) },
    })
    const refresh = useMutation({
        networkMode: "always",
        mutationFn: getWorkspace,
        onSuccess: () => { void client.invalidateQueries({ queryKey: workspaceListQuery.queryKey }) },
    })
    const direction = save.variables && "history" in save.variables ? save.variables.history : undefined
    const { conflict, review, saveError } = saveFailure(save.error, !!saved, direction)

    function replaceDraft(document: WorkspaceDocument) {
        bumpRevision((revision) => revision + 1)
        setTitleOverride(undefined)
        setPreviewDocument(document)
    }

    // Submit the exact document accepted by this event. A render or remount must never initiate a write.
    function persist(input: SaveInput, onRestored?: OnWorkspaceRestored) {
        if (save.isPending || refresh.isPending || conflict) return
        if ("history" in input) {
            if (dirty || requiresOverwrite || !saved) return
            if (input.history !== "restore" && !saved.history?.[input.history]) return
        } else if (input.automatic && requiresOverwrite) return
        save.mutate(input, {
            onSuccess(workspace) {
                creation.complete()
                replaceDraft(workspace.document)
                setRequiresOverwrite(false)
                onSaved(workspace)
                if ("history" in input) onRestored?.(workspace.document, input.history)
            },
        })
    }

    return {
        draft,
        previewDocument,
        localRevision,
        dirty,
        requiresOverwrite,
        conflict,
        // Resolve a stale revision or an uncertain create before accepting another document.
        editingLocked: !!review || conflict || requiresOverwrite || (!saved && !!saveError),
        saveError,
        saving: save.isPending,
        autoSaved: save.isSuccess && ("history" in save.variables || save.variables.automatic) && !dirty,
        savedId: saved?.id,
        revision: saved?.revision,
        history: saved?.history,
        direction,
        review,
        cancelReview: save.reset,
        moveHistory(history: HistoryDirection, onRestored: OnWorkspaceRestored) {
            persist({ history }, onRestored)
        },
        restoreVersion(targetRevision: number, onRestored: OnWorkspaceRestored) {
            persist({ history: "restore", targetRevision }, onRestored)
        },
        confirmHistory(onRestored: OnWorkspaceRestored) {
            if (review && save.variables && "history" in save.variables) {
                persist({ ...save.variables, confirmBindings: true }, onRestored)
            }
        },
        refreshing: refresh.isPending,
        refreshFailed: refresh.isError,
        rename(title: string) {
            if (!draft || title === draft.title || save.isPending || refresh.isPending) return
            bumpRevision((revision) => revision + 1)
            setTitleOverride(title)
            persist({ document: { ...draft, title }, automatic: true })
        },
        applyGenerated(document: WorkspaceDocument) {
            const next = replaceEqualDeep(draft, document)
            if (next === draft) return false
            replaceDraft(next)
            persist({ document: next, automatic: true })
            return true
        },
        saveDraft() {
            if (draft && dirty) persist({ document: draft, automatic: false })
        },
        readLatest(onRestored: OnWorkspaceRestored, staleHistory = false) {
            if (!saved || refresh.isPending || save.isPending || (!conflict && !staleHistory) || (staleHistory && dirty)) return
            const syncHistory = !!direction || staleHistory
            refresh.mutate(saved.id, {
                onSuccess(workspace) {
                    const matchesDraft = JSON.stringify(workspace.document) === JSON.stringify(draft)
                    if (matchesDraft || syncHistory) replaceDraft(workspace.document)
                    if (syncHistory) onRestored(workspace.document)
                    setRequiresOverwrite(!matchesDraft && !syncHistory)
                    save.reset()
                    onSaved(workspace)
                },
            })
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
