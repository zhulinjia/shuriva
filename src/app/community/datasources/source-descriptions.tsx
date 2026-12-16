import type { DescriptionTable } from "@shared/schemas/source-descriptions"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { LoaderCircle, Sparkles, X } from "lucide-react"
import { DescriptionContext, useSourceDescriptions, type Progress } from "./use-source-descriptions"
import { Button } from "@/components/ui/button"
import { fillSourceDescriptions } from "@/services/api/datasources"
import { ApiError } from "@/services/api/http"
import { notifySourceChange, schemaQueryKey } from "../queries"

function failureMessage(error: unknown) {
    if (error instanceof ApiError) {
        if (error.code === "ai_not_configured") return "请先在「模型服务」配置默认模型，再点击 AI 补全。"
        if (error.status === 404) return "数据源不存在，请刷新列表。"
        if (error.status === 403) return "请核对数据源权限及 AI 范围。"
        if (/[\u4e00-\u9fff]/.test(error.message)) return error.message
    }
    return "请检查数据源和模型服务，再点击 AI 补全。"
}

// Owned by the signed-in shell so closing the add form or switching pages does not lose a running job.
export function SourceDescriptionJobs({ children }: { children: ReactNode }) {
    const client = useQueryClient()
    const active = useRef(new Map<string, AbortController>())
    const [progress, setProgress] = useState(new Map<string, Progress>())
    useEffect(() => {
        const jobs = active.current
        return () => {
            for (const job of jobs.values()) job.abort()
            jobs.clear()
        }
    }, [])
    function stop(id: string) {
        const controller = active.current.get(id)
        if (controller) controller.abort()
        else setProgress(previous => {
            const next = new Map(previous)
            next.delete(id)
            return next
        })
    }
    async function start(id: string, table?: DescriptionTable) {
        if (active.current.has(id)) return
        const controller = new AbortController()
        active.current.set(id, controller)
        const update = (value: Progress) => setProgress(previous => new Map(previous).set(id, { ...value, table: table?.name }))
        update({ busy: true, message: "正在补全表和字段说明…" })
        let cursor: string | undefined
        let tables = 0
        let fields = 0
        let remaining = Infinity
        try {
            do {
                controller.signal.throwIfAborted()
                const result = await fillSourceDescriptions(id, { cursor, table }, controller.signal)
                controller.signal.throwIfAborted()
                if (result.remaining >= remaining) throw new Error("Description batch did not advance")
                remaining = result.remaining
                tables += result.tables
                fields += result.fields
                cursor = result.cursor
                if (cursor && (result.tables || result.fields)) notifySourceChange(client, id, "grant")
                if (remaining) {
                    update({ busy: true, message: `已补全 ${tables + fields} 项，还剩 ${remaining} 项` })
                } else {
                    const summary = !tables && !fields ? "授权范围内没有待补全的说明。"
                        : table ? "已保存" + [tables && "表说明", fields && ` ${fields} 个字段的说明`].filter(Boolean).join("和") + "。"
                        : `已补全 ${tables} 张表、${fields} 个字段的说明，可在详情中修改。`
                    update({ message: summary + (result.partialSchema ? "仅处理已读取的结构。" : "") })
                }
            } while (cursor)
        } catch (error) {
            const cancelled = controller.signal.aborted
            const saved = tables + fields ? `已保存 ${tables + fields} 项。` : ""
            update({ error: !cancelled, message: saved + (cancelled ? "已停止补全。" : "说明补全未完成。" + failureMessage(error)) })
        } finally {
            if (active.current.get(id) === controller) {
                active.current.delete(id)
                void client.invalidateQueries({ queryKey: schemaQueryKey(id) })
                if (tables + fields || controller.signal.aborted) notifySourceChange(client, id, "descriptions")
            }
        }
    }
    return <DescriptionContext.Provider value={{ progress, start, stop }}>{children}</DescriptionContext.Provider>
}

export function DescriptionAction({ id, label, draft, disabled, table, restricted }: {
    id: string; label: string; draft: boolean; disabled: boolean; table?: DescriptionTable; restricted?: boolean
}) {
    const { start, progress } = useSourceDescriptions()
    const busy = progress.get(id)?.busy
    const hint = draft ? "请先保存该数据源的修改" : restricted ? "本表没有向 AI 开放的可读且未脱敏字段" : "使用默认模型补全并保存缺失说明。只发送已授权的表名、字段名和类型，会消耗模型额度。"
    return <span title={hint}>
        <Button variant={table ? "outline" : "ghost"} size="sm" aria-label={table ? "AI 补全本表" : "AI 补全说明 " + label}
            disabled={disabled || draft || busy || restricted}
            className="gap-1 px-1.5 text-primary" onClick={() => void start(id, table)}>
            {busy ? <LoaderCircle className="animate-spin" /> : <Sparkles aria-hidden />}
            <span className={table ? "" : "hidden @min-[700px]:inline"}>
                {busy ? "补全中" : table ? "AI 补全本表" : "AI 补全"}
            </span>
        </Button>
    </span>
}

export function DescriptionStatus({ id }: { id: string }) {
    const { progress, stop } = useSourceDescriptions()
    const state = progress.get(id)
    if (!state) return null
    return <div className={"relative col-span-full flex items-center gap-2 text-xs " + (state.error ? "text-warning" : "text-muted-foreground")}>
        <span className="min-w-0 wrap-anywhere" role={state.error ? "alert" : "status"}>{state.table && `「${state.table}」`}{state.message}</span>
        <Button size={state.busy ? "xs" : "icon-xs"} variant="ghost" onClick={() => stop(id)}
            aria-label={state.busy ? "停止补全" : "关闭补全提示"}>
            {state.busy ? "停止" : <X aria-hidden />}
        </Button>
    </div>
}
