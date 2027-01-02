import { ArrowDown, LoaderCircle } from "lucide-react"
import { useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { BrandGlyph } from "@/components/layout/brand-glyph"
import { Button } from "@/components/ui/button"
import { AssistantActivityList, AssistantRunDetails, PendingAssistantRun } from "./assistant-diagnostic"
import { AssistantResults, AssistantText } from "./assistant-results"
import { AssistantNotices } from "./assistant-recovery"
import { TaskSummary } from "./task-progress"
import { DictionaryConfirmation } from "./dictionary-confirmation"
import type { AssistantContext } from "./use-assistant-context"
import type { CreationExchange } from "./creation-history"

type Props = {
    context: AssistantContext
    pendingId?: string
    prompt: string
    hasTableTarget: boolean
    onSelect: () => void
    onRevise: () => void
    onFill: (value: string, fromReference?: boolean) => void
}

function Exchange({ question, children, run }: {
    question: string; children: ReactNode; run?: Pick<CreationExchange, "traceId" | "activity"> & { requestId: string }
}) {
    return (
        <article className="min-w-0">
            {question && (
                <div role="group" aria-label="我的提问" className="mb-5 ml-auto w-fit max-w-[90%] rounded-[1.25rem] rounded-br-md bg-secondary px-4 py-2.5
                    text-[15px] leading-7 whitespace-pre-wrap wrap-anywhere sm:mb-7 sm:max-w-[82%] sm:px-5 sm:py-3 sm:text-base">
                    {question}
                </div>
            )}
            <div className="flex items-center gap-2 text-primary">
                <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-primary text-primary-foreground"><BrandGlyph /></span>
                <span className="text-card-title font-semibold">Shuriva</span>
                {run?.traceId && <AssistantRunDetails requestId={run.requestId} traceId={run.traceId} />}
            </div>
            <div className="mt-2 min-w-0 text-[15px] leading-7 wrap-anywhere sm:pl-9 sm:text-base sm:leading-[1.8]
                [&_code]:rounded-md [&_code]:bg-muted [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:text-[0.91em]">
                <AssistantActivityList activity={run?.activity} />
                {children}
            </div>
        </article>
    )
}

function History({ context, pendingId, prompt, hasTableTarget, onSelect, onRevise, onFill }: Props) {
    const { history, reply } = context
    return <>
        {history.map(entry => entry.id !== reply?.requestId && (
            <Exchange key={entry.id} question={entry.question} run={{ requestId: entry.id, traceId: entry.traceId, activity: entry.activity }}>
                <AssistantText conversation text={entry.answer} />
            </Exchange>
        ))}
        {reply && (
            <Exchange key={reply.requestId} question={reply.instruction} run={reply}>
                <AssistantNotices feedback={reply.feedback} />
                <AssistantResults conversation delivered={reply.delivered} activity={reply.activity} blocks={reply.blocks} controls={{
                    context, disabled: !!pendingId, hasTableTarget, onSelect, onFill,
                }} />
                {reply.feedback?.dictionaryProposal && <DictionaryConfirmation proposal={reply.feedback.dictionaryProposal}
                    disabled={!!pendingId || !!context.warning} />}
                <TaskSummary progress={reply.feedback?.taskProgress}
                    onFill={pendingId || !reply.dialogueRef ? undefined : text => {
                    context.edited()
                    onFill(prompt.trim() && !context.suggestion ? prompt.trim() + "\n" + text : text)
                }} />
            </Exchange>
        )}
        {pendingId && (
            <Exchange key={pendingId} question={prompt.trim()}>
                <div role="status" className="flex flex-wrap items-center gap-2 text-muted-foreground">
                    <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
                    <PendingAssistantRun requestId={pendingId} />
                    <Button type="button" size="xs" variant="outline" onClick={onRevise}>停止并修改需求</Button>
                </div>
            </Exchange>
        )}
    </>
}

export function CreationThread(props: Props) {
    const { context, pendingId } = props
    const viewport = useRef<HTMLDivElement>(null)
    const content = useRef<HTMLDivElement>(null)
    const [showLatest, setShowLatest] = useState(false)
    const readingEarlier = useRef(false)
    const latest = context.reply?.requestId ?? context.history.at(-1)?.id

    useLayoutEffect(() => {
        const scroll = viewport.current
        const list = content.current
        if (!scroll || !list) return
        const update = () => {
            readingEarlier.current = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop > 96
            setShowLatest(readingEarlier.current)
        }
        const resize = new ResizeObserver(update)
        resize.observe(scroll)
        resize.observe(list)
        scroll.addEventListener("scroll", update)
        return () => {
            resize.disconnect()
            scroll.removeEventListener("scroll", update)
        }
    }, [])
    useLayoutEffect(() => {
        const scroll = viewport.current
        const exchange = content.current?.lastElementChild
        if (!scroll || !exchange || (!pendingId && readingEarlier.current)) return
        // Show the beginning of long replies. Keep short answers and their question together.
        const answer = exchange.lastElementChild?.previousElementSibling ?? exchange
        const anchor = exchange.clientHeight > scroll.clientHeight ? answer : exchange
        scroll.scrollTop += anchor.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 24
    }, [latest, pendingId])

    return (
        <div className="relative min-h-0 flex-1">
            <div ref={viewport} role="region" aria-label="对话记录" tabIndex={0}
                className="h-full overflow-y-auto overscroll-contain outline-none focus-visible:ring-1 focus-visible:ring-ring/30">
                <div ref={content} className="mx-auto flex w-full max-w-[54rem] flex-col gap-9 px-5 pt-4 pb-6 sm:gap-12 sm:px-8 sm:pt-8 sm:pb-10">
                    <History {...props} />
                </div>
            </div>
            {showLatest && (
                <Button type="button" size="icon-sm" variant="outline" aria-label="回到最新消息" title="回到最新消息"
                    className="absolute bottom-2 left-1/2 z-10 -translate-x-1/2 rounded-full bg-card shadow-raised"
                    onClick={() => { if (viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight }}>
                    <ArrowDown aria-hidden="true" />
                </Button>
            )}
        </div>
    )
}
