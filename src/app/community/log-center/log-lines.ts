import type { TraceEvent } from "@shared/schemas/assistant-trace"
import type { LogEntry, LogEvent } from "@shared/schemas/log-center"
import { eventSummary, kindLabels } from "./event-labels"
import { describeEvent, modelLabel, resultLabel, resultReason, surfaceLabel } from "./log-labels"

type Level = "INFO" | "WARN" | "ERROR"
type AssistantTrace = Extract<LogEntry, { kind: "ai" }>
export type LogLine = {
    key: string
    time: number
    level: Level
    category: string
    message: string
    extra?: string
    report: LogEntry
}

const category = {
    stage: "阶段", timing: "耗时", context: "上下文", dialogue: "对话", model: "模型", tool: "工具", decision: "决策", rejection: "校验",
}

function level(event: TraceEvent): Level {
    if (event.kind === "timing" && !event.ok) return "WARN"
    if (event.kind === "model" && event.action === "error") return "ERROR"
    if (event.kind === "decision" && event.tool === "review_delivery" && event.reason === "validation") return "WARN"
    if (event.kind === "dialogue" && event.status !== "restored" && event.status !== "restarted") return "WARN"
    if (event.kind === "model" && event.action === "invalid" || event.kind === "rejection"
        || event.kind === "tool" && event.code !== "ok") return "WARN"
    return "INFO"
}

function endLine(report: AssistantTrace): LogLine {
    const { traceId, startedAt, elapsedMs, outcome, repair, incomplete } = report
    const message = [
        resultLabel[outcome], resultReason(report),
        repair === "accepted" ? "自动修正已通过" : repair === "attempted" && "已尝试自动修正",
        incomplete && "部分事件未记录，统计可能不完整",
    ].filter(Boolean).join(" · ")
    return {
        report, key: traceId + "/end", time: startedAt + elapsedMs, category: "结束", message, extra: elapsedMs + " ms",
        level: outcome === "failed" ? "ERROR" : ["question", "blocked", "partial", "cancelled"].includes(outcome) || incomplete ? "WARN" : "INFO",
    }
}

function linesFor(report: AssistantTrace): LogLine[] {
    const { traceId, startedAt, events } = report
    const lines: LogLine[] = [{
        report, key: traceId + "/start", time: startedAt, level: "INFO", category: "开始",
        message: surfaceLabel(report), extra: modelLabel(report),
    }]
    for (const [index, { at, event }] of events.entries()) {
        const [message, extra] = describeEvent(event)
        lines.push({ report, time: startedAt + at, level: level(event), category: category[event.kind],
            key: traceId + "/" + index, message, extra })
    }
    lines.push(endLine(report))
    return lines
}

function eventLine(report: LogEvent, labels: Record<string, string>): LogLine {
    const { outcome, startedAt, elapsedMs } = report
    const label = report.componentRef && (labels[report.componentRef] || "组件 #" + report.componentRef.slice(0, 8))
    const count = report.kind === "query" && report.rowCount !== undefined ? report.rowCount + " 行" : undefined
    const level = outcome === "failed" ? "ERROR" : outcome === "succeeded" || outcome.startsWith("reviewed_") ? "INFO" : "WARN"
    return {
        key: report.requestId, time: startedAt + elapsedMs, report, level,
        category: kindLabels[report.kind], message: [label, eventSummary(report), count].filter(Boolean).join(" · "),
        extra: report.kind === "runtime" ? "浏览器上报" : elapsedMs + " ms",
    }
}

export function logLines(reports: LogEntry[], labels: Record<string, string>) {
    // A stable sort preserves recorded order for events in the same millisecond.
    return reports.toReversed().flatMap(report => report.kind === "ai" ? linesFor(report) : [eventLine(report, labels)])
        .sort((a, b) => a.time - b.time)
}
