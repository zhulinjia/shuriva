import { RefreshCw } from "lucide-react"
import type { AgentLogSummary } from "@shared/schemas/agent-log"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { stageLabel } from "../ai/diagnostic-labels"
import { resultLabel, resultReason } from "./log-labels"

export function RefreshLogs({ busy, refresh }: { busy: boolean; refresh: () => void }) {
    return <Button size="sm" variant="outline" disabled={busy} onClick={refresh}>
        <RefreshCw className={busy ? "animate-spin" : ""} />刷新
    </Button>
}

export function ExecutionResult({ report }: { report: AgentLogSummary }) {
    const { state, outcome } = report
    const title = state === "running" ? "执行中" : state === "interrupted" ? "已中断" : resultLabel[outcome]
    const failed = state === "interrupted" || state === "finished" && outcome === "failed"
    const reason = state === "finished" ? resultReason(report) : stageLabel[report.stage]
    return <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-nav">
        <span className={cn("rounded-md px-2 py-0.5 font-medium",
            failed ? "bg-destructive/10 text-destructive" : state === "running" ? "bg-muted text-primary"
                : ["partial", "question", "blocked", "cancelled"].includes(outcome)
                    ? "bg-warning-soft text-warning" : "bg-success-soft text-success")}>
            {title}
        </span>
        {reason && <span>{reason}</span>}
        {report.incomplete && <span className="text-warning">记录不完整</span>}
        {!report.detailed && <span className="text-muted-foreground">旧版摘要</span>}
    </span>
}
