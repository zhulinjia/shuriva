import type { DescriptionTable } from "@shared/schemas/source-descriptions"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { LoaderCircle, Sparkles, X } from "lucide-react"
import { DescriptionContext, useSourceDescriptions, type DescriptionOptions, type Progress } from "./use-source-descriptions"
import { SourceAction } from "./source-action"
import { Button } from "@/components/ui/button"
import { fillSourceDescriptions } from "@/services/api/datasources"
import { ApiError } from "@/services/api/http"
import { notifySourceChange, resetWorkspaceResults, schemaQueryKey } from "../queries"

function failureMessage(error: unknown) {
    if (error instanceof ApiError) {
        if (error.code === "ai_not_configured") return "请先在「模型服务」配置默认模型，再重试。"
        if (error.status === 404) return "数据源不存在，请刷新列表。"
        if (error.status === 403) return "请核对表和字段的读取权限。"
        if (/[\u4e00-\u9fff]/.test(error.message)) return error.message
    }
    return "请检查数据源和模型服务，再重试。"
}

const empty = { tables: 0, fields: 0, analyzed: 0, sensitive: 0, uncertain: 0, autoEnabled: 0, generated: 0, skipped: 0 }
type Continuation = { cursor: string; remaining: number; totals: typeof empty }

function summary({ tables, fields, analyzed, sensitive, uncertain, autoEnabled, generated, skipped }: typeof empty) {
    const notes = tables || fields ? `已补全 ${tables} 张表、${fields} 个字段的说明。` : ""
    const analysis = analyzed ? `已分析 ${analyzed} 个字段，敏感 ${sensitive} 个，不确定 ${uncertain} 个，自动开放取值 ${autoEnabled} 个。` : ""
    const values = generated ? `已补全 ${generated} 个字段的取值显示。` : ""
    return notes + analysis + values + (skipped ? `${skipped} 个字段保留原显示。` : "")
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
    async function start(id: string, options: DescriptionOptions = {}, continuation?: Continuation) {
        if (active.current.has(id)) return
        const controller = new AbortController()
        active.current.set(id, controller)
        const update = (value: Progress) => setProgress(previous => new Map(previous).set(id, { ...value, table: options.table?.name }))
        // An analysis-only batch can change value access. Invalidate the assistant scope in this and other tabs.
        function refresh(analysis: boolean) {
            if (analysis) resetWorkspaceResults(client, id, "source")
            notifySourceChange(client, id, analysis ? "preferences" : "descriptions")
            void client.invalidateQueries({ queryKey: schemaQueryKey(id) })
        }
        let dictionaries = false
        let cursor = continuation?.cursor
        let remaining = continuation?.remaining ?? Infinity
        const totals = { ...(continuation?.totals ?? empty) }
        update({ busy: true, message: "正在分析字段并补全说明…" })
        try {
            do {
                controller.signal.throwIfAborted()
                const result = await fillSourceDescriptions(id, { ...options, cursor, ...(dictionaries && { dictionaries: true }) }, controller.signal)
                controller.signal.throwIfAborted()
                if (result.remaining >= remaining) throw new Error("Description batch did not advance")
                remaining = result.remaining
                totals.tables += result.tables
                totals.fields += result.fields
                totals.analyzed += result.analyzed
                totals.sensitive += result.sensitive
                totals.uncertain += result.uncertain
                totals.autoEnabled += result.autoEnabled
                totals.generated += result.dictionaries?.generated ?? 0
                totals.skipped += result.dictionaries?.skipped ?? 0
                cursor = result.cursor
                if (result.analyzed || result.tables || result.fields || result.dictionaries?.generated) refresh(result.analyzed > 0)
                // The dictionary pass has its own cursor, counts and permission checks.
                if (!dictionaries && !cursor && result.dictionaryCursor) {
                    dictionaries = true
                    cursor = result.dictionaryCursor
                    remaining = Infinity
                }
                if (cursor) {
                    const message = dictionaries ? summary(totals) + "正在补全取值显示…" :
                        `已分析 ${totals.analyzed} 个字段，已补全 ${totals.tables + totals.fields} 项说明，还剩 ${remaining} 项。`
                    update({ busy: true, dictionaries, message })
                } else {
                    const message = summary(totals) || "可读范围内没有待分析的字段或待补全的说明。"
                    update({ message: message + (result.partialSchema ? "仅处理已读取的结构。" : "") })
                }
            } while (cursor)
        } catch (error) {
            if (active.current.get(id) !== controller) return
            const cancelled = controller.signal.aborted
            const pending = !dictionaries && cursor && !(error instanceof ApiError && error.status === 409)
                ? { cursor, remaining, totals } : undefined
            const message = cancelled ? "已停止。" : (dictionaries ? "取值显示未补全。" : "分析与补全未完成。") + failureMessage(error)
            update({ error: !cancelled, message: summary(totals) + message,
                resume: pending ? () => void start(id, options, pending) : undefined })
            // An interrupted response may have reached the server's commit point.
            refresh(!dictionaries)
        } finally {
            if (active.current.get(id) === controller) active.current.delete(id)
        }
    }
    return <DescriptionContext.Provider value={{ progress, start, stop }}>{children}</DescriptionContext.Provider>
}

export function DescriptionAction({ id, label, draft, disabled, table, restricted, reanalyze }: {
    id: string; label: string; draft: boolean; disabled: boolean; table?: DescriptionTable; restricted?: boolean; reanalyze?: boolean
}) {
    const { start, progress } = useSourceDescriptions()
    const busy = progress.get(id)?.busy
    const hint = draft ? "请先保存该数据源的修改" : restricted ? "本表没有可读字段" :
        (reanalyze ? "重新分析全部可读字段。" : "分析未判定的字段并补全缺失的说明。") +
        "普通字段自动开放取值，敏感和不确定字段默认关闭。AI 分析结构后，会用已开放字段的少量去重值生成并保存显示名称和颜色。保留手动设置，消耗默认模型额度。"
    const unavailable = disabled || draft || busy || restricted
    const icon = busy ? <LoaderCircle aria-hidden className="animate-spin" /> : <Sparkles aria-hidden />
    if (!table) return <SourceAction action="AI 分析与补全" source={label} hint={busy ? "分析与补全中" : hint}
        disabled={unavailable} onClick={() => void start(id)}>
        {icon}
    </SourceAction>
    const title = reanalyze ? "AI 重新分析本表" : "AI 分析与补全本表"
    return <span title={hint}>
        <Button variant="outline" size="sm" aria-label={title} aria-description={hint} disabled={unavailable}
            className="gap-1 px-1.5 text-primary" onClick={() => void start(id, { table, reanalyze })}>
            {icon}
            <span>{busy ? "分析与补全中" : title}</span>
        </Button>
    </span>
}

export function DescriptionStatus({ id, allowResume }: { id: string; allowResume?: boolean }) {
    const { progress, stop } = useSourceDescriptions()
    const state = progress.get(id)
    if (!state) return null
    return <div className={"relative col-span-full flex items-center gap-2 text-xs " + (state.error ? "text-warning" : "text-muted-foreground")}>
        <span className="min-w-0 wrap-anywhere" role={state.error ? "alert" : "status"}>{state.table && `「${state.table}」`}{state.message}</span>
        {allowResume && state.resume && <Button size="xs" variant="outline" onClick={state.resume}>继续分析与补全</Button>}
        <Button size={state.busy ? "xs" : "icon-xs"} variant="ghost" onClick={() => stop(id)}
            aria-label={state.busy ? "停止分析与补全" : "关闭分析与补全提示"}>
            {state.busy ? "停止" : <X aria-hidden />}
        </Button>
    </div>
}
