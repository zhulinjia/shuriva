import { useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { isApiEngine, type PublicDatasource } from "@shared/schemas/datasource"
import { ConfirmDialog } from "@/components/common/confirm-dialog"
import { deleteDatasource } from "@/services/api/datasources"
import { ApiError } from "@/services/api/http"
import { datasourceListQuery, notifySourceChange, resetWorkspaceResults, schemaQueryKey, workspaceListQuery, workspaceTrashQuery } from "../queries"

type Removal = { source: PublicDatasource; label: string; draft: boolean; linked: number }

function removalMessage(target: Removal) {
    const effect = target.source.engine === "file"
        ? "将永久删除 Shuriva 内的导入副本和配置，不影响原始文件。"
        : isApiEngine(target.source.engine) ? "将移除本地保存的服务连接和接口配置，外部服务中的数据不受影响。"
        : "将移除 Shuriva 内的连接和配置，不会删除原数据库或其中的数据。"
    return effect + (target.draft ? "该来源未保存的修改也会丢失。" : "") +
        (target.linked ? `仍有关联的工作台（${target.linked} 个），解除引用后才能删除。` : "")
}

export function useSourceRemoval(onRemoved: (id: string) => void) {
    const client = useQueryClient()
    const [target, setTarget] = useState<Removal>()
    const [notice, setNotice] = useState<{ message: string; failed?: boolean }>()
    const remove = useMutation({
        mutationFn: ({ source }: Removal) => deleteDatasource(source.id),
        retry: false,
        onSettled: async (_, error, { source, label }) => {
            const missing = error instanceof ApiError && error.status === 404
            const cleanupFailed = error instanceof ApiError && error.code === "datasource_pool_close_failed"
            if (!error || missing || cleanupFailed) {
                await client.cancelQueries({ queryKey: datasourceListQuery.queryKey })
                client.setQueryData(datasourceListQuery.queryKey, list => list?.filter(item => item.id !== source.id))
                client.removeQueries({ queryKey: schemaQueryKey(source.id) })
                resetWorkspaceResults(client, source.id, "source")
                notifySourceChange(client, source.id, "removed")
                onRemoved(source.id)
            }
            if (error instanceof ApiError && error.status === 409) {
                const specific = error.code === "workspace_document_unavailable" || error.code === "database_operation_pending"
                setNotice({ failed: true, message: specific ? error.message :
                    `「${label}」仍被工作台或操作任务引用，请先解除引用再删除。` })
                void client.invalidateQueries({ queryKey: workspaceListQuery.queryKey })
                void client.invalidateQueries({ queryKey: workspaceTrashQuery.queryKey })
            } else if (error && !missing) {
                setNotice({ failed: true, message: cleanupFailed ? error.message : `无法确认「${label}」的删除结果，请刷新列表核对。` })
            } else {
                setNotice({ message: missing ? `「${label}」已不存在。` : `已删除「${label}」。` })
            }
            setTarget(undefined)
            void client.invalidateQueries({ queryKey: datasourceListQuery.queryKey })
        },
    })
    return {
        request(value: Removal) {
            setNotice(undefined)
            setTarget(value)
        },
        pending: remove.isPending,
        feedback: <>
            {notice && <p role={notice.failed ? "alert" : "status"} className={"wrap-anywhere text-sm " + (notice.failed ? "text-destructive" : "text-success")}>{notice.message}</p>}
            {target && <ConfirmDialog open title={`删除数据源「${target.label}」？`}
                description={removalMessage(target)} confirmLabel="确认删除" pending={remove.isPending}
                onOpenChange={open => { if (!open && !remove.isPending) setTarget(undefined) }}
                onConfirm={() => { if (!remove.isPending) remove.mutate(target) }} />}
        </>,
    }
}
