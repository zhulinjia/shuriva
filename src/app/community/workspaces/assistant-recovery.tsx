import { Button } from "@/components/ui/button"
import type { AssistantError } from "@shared/schemas/assistant-error"
import { taskBlocker } from "@shared/schemas/assistant-turn"
import type { AssistantContext } from "./use-assistant-context"
import type { AssistantReply, AssistantThread } from "./use-assistant-turn"

export function AssistantNotices({ feedback }: Pick<AssistantReply, "feedback">) {
    if (!feedback?.notices.length && !feedback?.partial) return null
    return <div className="space-y-1 text-label text-warning" role="status">
        {feedback.partial && <p className="font-medium">本轮可用范围受限</p>}
        {feedback.notices.map((notice, i) => <p key={i}>{notice}</p>)}
    </div>
}

type RecoveryProps = {
    context: AssistantContext
    disabled: boolean
    onSources: () => void
    failure?: AssistantError
    sourceIssue?: AssistantThread["sourceIssue"]
    retry?: {
        prompt: string
        fill: (value: string) => void
        send: (value: string) => void
    }
}

export function AssistantRecovery({ context, disabled, onSources, failure, sourceIssue, retry }: RecoveryProps) {
    const action = failure?.action ?? context.reply?.feedback?.action
    if (sourceIssue) return <div className="flex flex-wrap items-center gap-2 text-label text-warning">
        <span>{sourceIssue === "sources_restricted" ? "当前数据源的 AI 访问受限。" : "上次未能读取数据源。"}核对并确认数据源后可以重试。</span>
        <Button type="button" size="xs" variant="outline" disabled={disabled} onClick={onSources}>核对数据源</Button>
    </div>
    if (action === "refresh" && failure?.code !== "workspace_revision_conflict") {
        return <Button type="button" size="xs" variant="outline" disabled={disabled} onClick={onSources}>核对数据源</Button>
    }
    const previous = context.retryInstruction
    if (!previous || !retry || context.warning || context.next || context.focus) return null
    if (failure?.code === "ai_dialogue_unavailable" && retry.prompt.trim() !== previous) {
        return <Button type="button" size="xs" variant="outline" disabled={disabled}
            onClick={() => retry.fill(retry.prompt ? previous + "\n" + retry.prompt : previous)}>填入上次需求</Button>
    }
    if (failure || retry.prompt || !context.reply || !taskBlocker(context.reply.blocks) || action === "narrow") return null
    return <Button type="button" size="xs" variant="outline" disabled={disabled} onClick={() => {
        retry.fill(previous)
        retry.send(previous)
    }}>重新生成</Button>
}
