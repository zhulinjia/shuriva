import { useCallback, useEffect, useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import type { WorkspaceSummary } from "@shared/schemas/workspace-summary"
import { deleteWorkspace, duplicateWorkspace, manageWorkspace } from "@/services/api/workspaces"
import { ApiError } from "@/services/api/http"
import { notifyWorkspaceChanges, workspaceListQuery, workspaceTrashQuery } from "../queries"
import { useCreateOperation } from "../use-create-operation"
import { useReportPending } from "../use-report-dirty"

type Action = "favorite" | "group" | "duplicate" | "trash" | "restore" | "delete"
type Request = { workspace: WorkspaceSummary; action: Action; value?: string }
export type Prompt = { workspace: WorkspaceSummary; action: Exclude<Action, "favorite" | "restore"> }
export type ChooseAction = (workspace: WorkspaceSummary, action: Action) => void

function failureMessage(error: unknown) {
    if (!(error instanceof ApiError)) return "操作未完成，请核对输入或重试。"
    if (error.status === 409 || error.status === 404) return "工作台已变化，请关闭后按最新列表重新操作。"
    if (!error.status || error.status >= 500) return "未确认操作结果，请先核对工作台列表。"
    return /[\u4e00-\u9fff]/.test(error.message) ? error.message : "操作未完成，请检查工作台状态。"
}

export function useWorkspaceManagement(onPendingChange: (pending: boolean) => void, onDuplicated: () => void) {
    const client = useQueryClient()
    const creation = useCreateOperation()
    const [prompt, setPrompt] = useState<Prompt>()
    const operation = useMutation({
        mutationFn: async ({ workspace, action, value = "" }: Request) => {
            const { id, revision, organizationRevision, favorite } = workspace
            if (action === "duplicate") {
                const body = { revision, title: value }
                await duplicateWorkspace(id, body, creation.key({ id, ...body }))
                creation.complete()
                return "已创建工作台副本。"
            }
            if (action === "delete") {
                await deleteWorkspace(id, revision)
                return "已永久删除工作台。"
            }
            const change = action === "favorite" ? { action, favorite: !favorite } as const :
                action === "group" ? { action, group: value } as const : { action }
            await manageWorkspace(id, { revision, organizationRevision, ...change })
            if (action === "favorite") return favorite ? "已取消收藏。" : "已收藏。"
            if (action === "group") return value ? "分组已更新。" : "已移出分组。"
            return action === "trash" ? "已移至回收站。" : "工作台已恢复。"
        },
        onSuccess: async (_, { workspace, action }) => {
            if (action === "trash" || action === "restore" || action === "delete") {
                const key = action === "trash" ? workspaceListQuery.queryKey : workspaceTrashQuery.queryKey
                await client.cancelQueries({ queryKey: key })
                client.setQueryData<WorkspaceSummary[]>(key, items => items?.filter(item => item.id !== workspace.id))
            }
            await notifyWorkspaceChanges(client, action === "trash" || action === "delete" ? workspace.id : undefined)
            if (action === "duplicate") onDuplicated()
            setPrompt(undefined)
        },
        onError: async (error, request) => {
            if (request.action === "duplicate") creation.failed(error)
            await notifyWorkspaceChanges(client)
        },
    })
    useReportPending(operation.isPending, onPendingChange)
    const { isSuccess, reset, isPending, mutate } = operation
    useEffect(() => {
        if (!isSuccess) return
        const timer = setTimeout(reset, 4500)
        return () => clearTimeout(timer)
    }, [isSuccess, reset])
    const choose = useCallback<ChooseAction>((workspace, action) => {
        if (isPending) return
        reset()
        if (action === "favorite" || action === "restore") mutate({ workspace, action })
        else setPrompt({ workspace, action })
    }, [isPending, reset, mutate])
    return {
        choose, prompt, pending: operation.isPending, result: operation.data,
        error: operation.isError ? failureMessage(operation.error) : "",
        close() { if (!operation.isPending) { setPrompt(undefined); operation.reset() } },
        submit(value: string) { if (prompt && !operation.isPending) operation.mutate({ ...prompt, value: value.trim() }) },
    }
}
