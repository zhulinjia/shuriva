import { useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import type { DictionaryProposal } from "@shared/schemas/source-dictionary"
import { tableToneLabels } from "@shared/schemas/workspace-blocks/table-format"
import { sourceDictionary } from "@/services/api/datasources"
import { ApiError, apiErrorMessage } from "@/services/api/http"
import { Button } from "@/components/ui/button"
import { notifySourceChange, schemaQueryKey } from "../queries"

export function DictionaryConfirmation({ proposal, disabled }: { proposal: DictionaryProposal; disabled: boolean }) {
    const client = useQueryClient()
    const [state, setState] = useState<"ready" | "saving" | "done" | "closed" | "expired">("ready")
    const [error, setError] = useState("")
    const { sourceId, sourceName, current, request } = proposal
    const { table, field, change } = request
    async function save() {
        if (state !== "ready" || disabled) return
        setState("saving")
        setError("")
        try {
            await sourceDictionary(sourceId, request)
            setState("done")
            notifySourceChange(client, sourceId, "descriptions")
        } catch (cause) {
            setState(cause instanceof ApiError && [403, 404, 409].includes(cause.status) ? "expired" : "ready")
            setError(apiErrorMessage(cause, "未能保存，请重试。"))
        } finally {
            void client.invalidateQueries({ queryKey: schemaQueryKey(sourceId) })
        }
    }
    if (state === "expired") return <p role="alert">{error} 请重新提出修改。</p>
    if (state === "closed") return <p role="status">已取消，未修改数据源。</p>
    if (state === "done") return <p role="status">已更新「{sourceName}」的显示设置，后续 AI 补全会保留你的修改。</p>
    return <section aria-label="确认修改数据源显示" className="mt-2 space-y-1.5 border-t pt-2 text-label wrap-anywhere">
        <p className="font-medium">{sourceName} · {table}.{field}</p>
        <p>原值 {String(current.value)}</p>
        {change.label !== undefined && <p>名称　{current.label} → {change.label}</p>}
        {change.color !== undefined && <p>颜色　{current.color ? tableToneLabels[current.color] : "无"} → {change.color ? tableToneLabels[change.color] : "无"}</p>}
        {error && <p role="alert" className="text-destructive">{error}</p>}
        <div className="flex flex-wrap gap-2">
            <Button size="xs" disabled={disabled || state === "saving"} onClick={() => void save()}>
                {state === "saving" ? "正在保存…" : "确认修改数据源"}
            </Button>
            <Button size="xs" variant="outline" disabled={state === "saving"} onClick={() => setState("closed")}>取消</Button>
        </div>
    </section>
}
