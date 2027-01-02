import { useState } from "react"
import { ChevronRight } from "lucide-react"
import type { AgentLogEntry, AgentLogStep } from "@shared/schemas/agent-log"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { CopyData, ExecutionData, LogValue } from "./execution-data"
import { describeEvent, localTime } from "./log-labels"
import { eventCategory, eventLevel } from "./log-lines"

const labels = {
    context: "上下文", submission: "模型与提交", tool_result: "工具结果", diagnostic: "诊断",
    changes: "差异", outcome: "交付结果",
} satisfies Record<AgentLogStep["category"], string>

type Event = AgentLogEntry["event"]

function matches(event: Event, category: string) {
    if (!category) return true
    if (event.kind === "detail") return event.category === category
    switch (category) {
        case "context": return event.kind === "context" || event.kind === "dialogue"
        case "submission": return event.kind === "model"
        case "tool_result": return event.kind === "tool"
        case "diagnostic": return eventLevel(event) !== "INFO" || event.kind === "decision" &&
            (!!event.issue || event.reason === "no_progress" || event.reason === "retry" || event.reason === "correction")
        default: return false
    }
}

function describeDetail({ data, modelCall, category }: Extract<Event, { kind: "detail" }>) {
    const items = category === "changes" ? data.changes : category === "diagnostic" ? data.issues : undefined
    return [
        category === "archive" ? "已归档事件" : labels[category],
        [modelCall && `第 ${modelCall} 次模型调用`, typeof data.tool === "string" && data.tool,
            typeof data.previousCall === "number" && `对照第 ${data.previousCall} 次调用`,
            data.origin === "draft" && "草稿变更", data.source === "reuse" && "复用已有反馈",
            data.repair === true && "局部修正", data.rejected === true && "提交被拒绝", data.ok === false && "工具未通过",
            Array.isArray(items) && `${items.length} 项`, data.isolated === true && "私有步骤，内容已隔离",
        ].filter(Boolean).join(" · "),
    ]
}

function ExecutionEvent({ entry, startedAt }: { entry: AgentLogEntry; startedAt: number }) {
    const [open, setOpen] = useState(false)
    const { event, seq, at } = entry
    const [message, extra] = event.kind === "detail" ? describeDetail(event) : describeEvent(event)
    const severity = event.kind === "detail" ? event.category === "diagnostic" ? "WARN" : "INFO" : eventLevel(event)
    return <li className="min-w-0">
        <details className="group/event min-w-0 open:bg-muted/20" onToggle={event => setOpen(event.currentTarget.open)}>
            <summary className="flex cursor-pointer list-none items-start gap-2 px-3 py-3 hover:bg-muted/40 focus-visible:-outline-offset-2 @min-[680px]:px-4">
                <ChevronRight aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground group-open/event:rotate-90" />
                <span className="grid min-w-0 flex-1 gap-x-3 gap-y-1 text-nav wrap-anywhere @min-[680px]:grid-cols-[9rem_4rem_1fr]">
                    <span className="flex items-baseline gap-2 font-mono text-label leading-5 tabular-nums">
                        <span>#{seq}</span>
                        <time title={localTime(startedAt + at)} className="text-muted-foreground">+{at} ms</time>
                    </span>
                    <span className={cn("leading-5", severity === "ERROR" ? "text-destructive" :
                        severity === "WARN" ? "text-warning" : "text-muted-foreground")}>
                        {event.kind === "detail" ? "明细" : eventCategory[event.kind]}
                    </span>
                    <span className="grid min-w-0 gap-1">
                        <span className="font-medium leading-5">{message}</span>
                        {extra && <span className="text-muted-foreground">{extra}</span>}
                    </span>
                </span>
            </summary>
            {open && <div className="grid min-w-0 grid-cols-1 gap-2 px-3 pb-4 text-nav wrap-anywhere @min-[680px]:pr-4 @min-[680px]:pl-10">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-label text-muted-foreground">{localTime(startedAt + at)}</span>
                    <CopyData value={entry} label="复制事件" />
                </div>
                {event.kind === "detail" ? <ExecutionData data={event.data} /> : <LogValue value={event} />}
            </div>}
        </details>
    </li>
}

export function ExecutionEvents({ entries, startedAt, more }: { entries: AgentLogEntry[]; startedAt: number; more: boolean }) {
    const [category, setCategory] = useState("")
    const visible = entries.filter(({ event }) => matches(event, category))
    return <section className="grid min-w-0 grid-cols-1 gap-3" aria-label="执行过程">
        <div className="flex flex-wrap items-baseline gap-2">
            <h3 className="font-semibold">事件明细</h3>
            <span role="status" className="text-nav text-muted-foreground">
                已加载 {entries.length} 条{more && "，还有后续事件"}{category && ` · 当前匹配 ${visible.length} 条`}
            </span>
        </div>
        <div role="group" aria-label="筛选已加载事件" className="flex flex-wrap gap-1">
            {Object.entries({ "": "全部事件", ...labels }).map(([key, label]) =>
                <Button key={key} variant="ghost" size="sm" aria-pressed={category === key}
                    className="text-muted-foreground aria-pressed:bg-secondary aria-pressed:text-secondary-foreground"
                    onClick={() => setCategory(key)}>{label}</Button>)}
        </div>
        {visible.length ? <ol aria-label="按执行顺序排列的事件" className="min-w-0 divide-y rounded-xl border bg-card">
            {visible.map(entry => <ExecutionEvent key={entry.seq} entry={entry} startedAt={startedAt} />)}
        </ol> : <p role="status" className="py-5 text-center text-nav text-muted-foreground">
            {more ? "已加载的事件中没有此类记录，可继续加载。" : "没有匹配的事件。"}
        </p>}
    </section>
}
