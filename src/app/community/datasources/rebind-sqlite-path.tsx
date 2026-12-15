import { useState } from "react"
import { useMutation } from "@tanstack/react-query"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { rebindSqlitePath } from "@/services/api/datasources"
import { apiErrorMessage } from "@/services/api/http"
import { useReportPending } from "../use-report-dirty"

type Props = {
    sourceId: string
    onSaved: () => void
    onPendingChange: (pending: boolean) => void
}

export function RebindSqlitePath({ sourceId, onSaved, onPendingChange }: Props) {
    const [path, setPath] = useState("")
    const save = useMutation({ mutationFn: () => rebindSqlitePath(sourceId, path.trim()), onSuccess: onSaved })
    useReportPending(save.isPending, onPendingChange)
    return (
        <form className="mt-6 max-w-lg rounded-lg border p-4" onSubmit={(event) => { event.preventDefault(); save.mutate() }}>
            <p role="alert" className="mb-3 text-sm">此连接原先保存了相对路径。请确认原始数据库文件的绝对路径。</p>
            <fieldset disabled={save.isPending} className="grid gap-3">
                <label className="grid gap-1 text-sm">
                    数据库文件的绝对路径
                    <Input required value={path} onChange={(event) => setPath(event.target.value)} />
                </label>
                <Button type="submit" disabled={!path.trim()}>确认并重新连接</Button>
            </fieldset>
            {save.isError && <p className="mt-2 text-sm text-destructive" role="alert">{apiErrorMessage(save.error, "无法重新绑定数据库文件。")}</p>}
        </form>
    )
}
