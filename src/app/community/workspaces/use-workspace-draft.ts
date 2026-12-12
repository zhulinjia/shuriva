import { useState } from "react"
import { replaceEqualDeep, useMutation, useQueryClient } from "@tanstack/react-query"
import type { StoredWorkspace } from "@shared/schemas/workspace-response"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import { ApiError } from "@/services/api/http"
import { createWorkspace, getWorkspace, updateWorkspace } from "@/services/api/workspaces"
import { useCreateOperation } from "../use-create-operation"
import { workspaceListQuery } from "../queries"

export function useWorkspaceDraft(
    saved: StoredWorkspace | null,
    initialDocument: WorkspaceDocument | undefined,
) {
    const client = useQueryClient()
    const [draft, setDraft] = useState(saved?.document ?? initialDocument ?? null)
    const [requiresOverwrite, setRequiresOverwrite] = useState(false)
    const dirty = draft !== null && draft !== saved?.document && JSON.stringify(draft) !== JSON.stringify(saved?.document ?? null)

    const creation = useCreateOperation()
    const save = useMutation({
        mutationFn: (document: WorkspaceDocument) => saved ? updateWorkspace(saved, document) : createWorkspace(document, creation.key(document)),
        onSuccess: () => { void client.invalidateQueries({ queryKey: workspaceListQuery.queryKey }) },
    })
    const refresh = useMutation({
        mutationFn: getWorkspace,
        onSuccess: () => { void client.invalidateQueries({ queryKey: workspaceListQuery.queryKey }) },
    })
    const error = save.error
    const sourceOrDisplayChanged = error instanceof ApiError && ["workspace_missing_display", "file_source_changed"].includes(error.code ?? "")
    const conflict = error instanceof ApiError && error.status === 409 && !sourceOrDisplayChanged
    let saveError: string | null = null
    if (sourceOrDisplayChanged) saveError = error.message
    else if (conflict) saveError = "工作台已在其他设备更新。草稿已保留，读取当前版本后可以比较变更并重新保存。"
    else if (save.isError) saveError = "保存失败，草稿已保留，请重试。"

    return {
        draft,
        dirty,
        requiresOverwrite,
        conflict,
        saveError,
        saving: save.isPending,
        refreshing: refresh.isPending,
        refreshFailed: refresh.isError,
        applyGenerated(document: WorkspaceDocument) {
            setDraft((previous) => replaceEqualDeep(previous, document))
        },
        saveDraft(onSaved: (workspace: StoredWorkspace) => void) {
            // Per-mutation callbacks only update the editor while it is still mounted.
            if (!draft) return
            save.mutate(draft, {
                onSuccess(workspace) {
                    creation.complete()
                    setDraft(workspace.document)
                    setRequiresOverwrite(false)
                    onSaved(workspace)
                },
            })
        },
        readLatest(onSaved: (workspace: StoredWorkspace) => void) {
            if (!saved) return
            refresh.mutate(saved.id, {
                onSuccess(workspace) {
                    setRequiresOverwrite(JSON.stringify(workspace.document) !== JSON.stringify(draft))
                    save.reset()
                    onSaved(workspace)
                },
            })
        },
        restore() {
            if (!saved) return
            setDraft(saved.document)
            setRequiresOverwrite(false)
            save.reset()
            refresh.reset()
        },
    }
}
