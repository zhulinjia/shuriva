import { CircleHelp, Database, Loader2, MessagesSquare, Send, Sparkles } from "lucide-react"
import { Fragment, useLayoutEffect, useRef, type ComponentProps, type RefObject } from "react"
import { useStore, type StoreApi } from "zustand"
import type { AiMessage, CreationExchange, AssistantThread } from "./creation-history"
import { handlePromptKey } from "@/components/common/prompt-keyboard"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { Popover, PopoverContent, PopoverDescription, PopoverTitle, PopoverTrigger } from "@/components/ui/popover"
import { AiModelSelect } from "../ai/ai-model-select"
import { SqlButton } from "./database/button"
import { AssistantActivityList, AssistantDiagnostic, AssistantRunDetails, PendingAssistantRun } from "./assistant-diagnostic"
import type { AssistantError } from "@shared/schemas/assistant-error"
import type { AssistantContext } from "./use-assistant-context"
import { instructionLimitIssue } from "./use-assistant-turn"
import { AssistantResults, AssistantSelection } from "./assistant-results"
import { AssistantNotices, AssistantRecovery } from "./assistant-recovery"
import { TaskSummary } from "./task-progress"
import { DictionaryConfirmation } from "./dictionary-confirmation"

export type { AiMessage } from "./creation-history"

type InstructionFormProps = {
    hasThread: boolean
    instructions: StoreApi<string>
    updateInstruction: (value: string) => void
    pending: boolean
    pendingRequestId?: string
    disabled: boolean
    model: ComponentProps<typeof AiModelSelect>
    targetTitle?: string
    limited: boolean
    standaloneOnly: boolean
    scopeLocked: boolean
    onRestrictTarget: () => void
    instructionRef: RefObject<HTMLTextAreaElement | null>
    context: AssistantContext
    promptOnly: boolean
    onExpand: () => void
    onCollapse: () => void
    onCancel: () => void
    onClearTarget: () => void
    onEditAfterError?: () => void
    onReadLatest?: () => void
    consultation: boolean
    sourceIssue?: AssistantThread["sourceIssue"]
    scopeNotice?: string
    failure?: AssistantError
    onChooseSources: () => void
    onSubmit: (instruction: string, clearSubmitted: () => void) => void
}

function AssistantHeader({ sourceCount, onChooseSources, disabled }: {
    sourceCount: number
    onChooseSources: () => void
    disabled: boolean
}) {
    return (
        <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
            <div className="flex min-w-0 items-center gap-2">
                <span className="grid size-6 shrink-0 place-items-center rounded-md bg-primary/10 text-primary">
                    <Sparkles className="size-3.5" aria-hidden="true" />
                </span>
                <strong className="truncate text-label font-medium">AI 工作台助手</strong>
            </div>
            <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={onChooseSources}
                disabled={disabled}
                aria-description="选择本次 AI 可用的数据源，不会直接更改工作台绑定"
                title="选择本次 AI 可用的数据源，不会直接更改工作台绑定"
            >
                <Database aria-hidden="true" />
                AI 数据源 · {sourceCount}
            </Button>
        </header>
    )
}

type SidebarProps = InstructionFormProps & {
    memory?:React.ReactNode
    dialogueRef?: string
    script?: { checking: boolean; dismiss: () => void }
    messages: readonly AiMessage[]
    initialPreviewStatus?: string
    creationHistory?: readonly CreationExchange[]
    sourceCount: number
    error: string | null
    diagnostic?: AssistantError
}

export function LiveAiSidebar({
    memory,
    messages,
    initialPreviewStatus,
    dialogueRef,
    creationHistory,
    script,
    sourceCount,
    error,
    diagnostic,
    onChooseSources,
    ...formProps
}: SidebarProps) {
    const { pending, disabled, context, promptOnly } = formProps
    const scrollRef = useRef<HTMLDivElement>(null)
    useLayoutEffect(() => {
        const scroll = scrollRef.current
        if (scroll) scroll.scrollTop = scroll.scrollHeight
    }, [messages, pending, error, promptOnly, creationHistory])
    const history = creationHistory?.flatMap<AiMessage>(({ question, answer, id, traceId, activity }) => {
        const entries: AiMessage[] = [{ role: "user", text: question, run: { requestId: id, traceId, activity } }]
        if (context.reply?.requestId === id) entries.push({ role: "assistant", reply: context.reply })
        else if (answer) entries.push({ role: "assistant", text: answer })
        return entries
    }) ?? []
    const transcript = history.length ? [...history, ...messages] : messages
    function fillTask(text: string) {
        context.edited()
        const typed = formProps.instructions.getState().trim()
        formProps.updateInstruction(typed ? typed + "\n" + text : text)
        formProps.instructionRef.current?.focus()
        formProps.onEditAfterError?.()
    }
    return (
        <div className="workspace-assistant flex h-full min-h-0 flex-col bg-background" data-prompt-only={promptOnly}>
            <AssistantHeader sourceCount={sourceCount} onChooseSources={onChooseSources} disabled={pending || formProps.scopeLocked} />
            {memory}
            <div ref={scrollRef} className="workspace-conversation min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-3" aria-live="polite">
                <div className="flex flex-col gap-3">
                    {transcript.map((message, index) => (
                        <Fragment key={index - history.length}>
                        {("reply" in message || message.text) && <div
                            className={
                                message.role === "user"
                                    ? "ml-8 wrap-anywhere rounded-lg bg-primary/10 px-3 py-2.5 text-label leading-relaxed"
                                    : "mr-5 whitespace-pre-line wrap-break-word rounded-lg bg-muted/50 px-3 py-2.5 text-label leading-relaxed"
                            }
                        >
                            {"reply" in message && <AssistantNotices feedback={message.reply.feedback} />}
                            {"reply" in message ? (
                                <AssistantResults
                                    delivered={message.reply.delivered} activity={message.reply.activity}
                                    blocks={context.reply?.requestId === message.reply.requestId && message.reply.blocks.length ? context.reply.blocks : message.reply.blocks}
                                    controls={context.reply?.requestId === message.reply.requestId ? {
                                        context, disabled: disabled || pending || formProps.consultation,
                                        hasComponentTarget: formProps.limited,
                                        onSelect() { formProps.instructionRef.current?.focus() },
                                        onFill(label, fromReference) {
                                            formProps.updateInstruction(fromReference ? "" : label)
                                            formProps.instructionRef.current?.focus()
                                            formProps.onEditAfterError?.()
                                        },
                                    } : undefined}
                                />
                            ) : message.initialPreview && initialPreviewStatus ? initialPreviewStatus : message.text}
                            {"reply" in message && message.reply.feedback?.dictionaryProposal &&
                                context.reply?.requestId === message.reply.requestId &&
                                <DictionaryConfirmation key={message.reply.requestId} proposal={message.reply.feedback.dictionaryProposal}
                                    disabled={!!(disabled || pending || formProps.consultation || formProps.standaloneOnly || context.warning)} />}
                            {"reply" in message && <TaskSummary progress={message.reply.feedback?.taskProgress}
                                onFill={dialogueRef && dialogueRef === message.reply.dialogueRef && !disabled && !pending &&
                                    !formProps.consultation && !formProps.standaloneOnly && !context.warning ? fillTask : undefined} />}
                            {"run" in message && message.run?.traceId && <AssistantRunDetails requestId={message.run.requestId} traceId={message.run.traceId} />}
                        </div>}
                        {"run" in message && <AssistantActivityList activity={message.run?.activity} />}
                        </Fragment>
                    ))}
                    {!promptOnly && <SqlButton />}
                    {pending && (
                        <div className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground">
                            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                            {formProps.pendingRequestId
                                ? <PendingAssistantRun key={formProps.pendingRequestId} requestId={formProps.pendingRequestId} />
                                : "正在处理…"}
                            <Button type="button" size="xs" variant="outline" onClick={() => {
                                formProps.onCancel()
                                requestAnimationFrame(() => formProps.instructionRef.current?.focus())
                            }}>停止并修改需求</Button>
                        </div>
                    )}
                    {error && (
                        <div
                            role="alert"
                            className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-label text-destructive wrap-anywhere"
                        >
                            {error}
                            {formProps.onReadLatest && (
                                <Button type="button" size="sm" variant="outline" className="mt-2 block" disabled={disabled || pending}
                                    onClick={formProps.onReadLatest}>读取当前版本</Button>
                            )}
                            <AssistantDiagnostic diagnostic={diagnostic} />
                        </div>
                    )}
                </div>
            </div>
            {script && <div className="flex items-center justify-between gap-2 border-t px-3 py-2 text-label">
                <span role="status">{script.checking ? "正在检查脚本，不读取记录…" : "请在目标组件试运行。行详情需先打开记录。"}</span>
                <Button variant="ghost" size="sm" type="button" onClick={script.dismiss}>取消提案</Button>
            </div>}
            <InstructionForm {...formProps} onChooseSources={onChooseSources} failure={diagnostic} />
        </div>
    )
}

function InstructionHelp({ targetTitle }: { targetTitle?: string }) {
    return (
        <Popover>
            <PopoverTrigger
                render={<Button type="button" variant="ghost" size="icon-sm" className="text-muted-foreground" />}
                aria-label="AI 可用范围与操作说明"
                title="AI 可用范围与操作说明"
            >
                <CircleHelp aria-hidden="true" />
            </PopoverTrigger>
            <PopoverContent side="top" align="end" className="max-w-[calc(100vw-2rem)] gap-1.5 p-3 text-label">
                <PopoverTitle>AI 可用范围 · 不发送查询记录</PopoverTitle>
                <PopoverDescription>
                    {targetTitle
                        ? "仅调整已选组件。模型会收到需求、组件配置、查询结构与获准使用的数据源结构。"
                        : "按需发送需求、获准的结构和工作台配置。"}
                    模型可看到查询语句及其参数。请勿粘贴密钥或记录。脚本源码请在组件内编辑，试运行结果不会发送给模型。
                </PopoverDescription>
                <p>首次保存前请确认修改。已保存工作台的普通修改会自动保存。可在标题栏撤销或重做最近 20 步。独立查询不会覆盖当前工作台。</p>
                <p className="text-caption text-muted-foreground">Enter 发送，Shift + Enter 换行，Esc 收起对话。</p>
            </PopoverContent>
        </Popover>
    )
}

function InstructionActions({ model, targetTitle, pending, onCancel, disabled, failure }: Pick<
    InstructionFormProps, "model" | "targetTitle" | "pending" | "onCancel" | "disabled" | "failure"
>) {
    return (
        <div className="flex min-w-0 shrink-0 items-center gap-1">
            <div className="workspace-instruction-options flex min-w-0 flex-1 items-center gap-1">
                <AiModelSelect {...model} variant="toolbar" />
                <InstructionHelp targetTitle={targetTitle} />
            </div>
            {pending ? (
                <Button key="cancel" type="button" size="sm" variant="outline" className="w-16 px-1" onClick={onCancel}>
                    取消请求
                </Button>
            ) : (
                <Button key="send" type="submit" size="sm" className="w-16 px-1" disabled={disabled}>
                    <Send aria-hidden="true" />
                    {failure?.action === "retry" ? "重试" : "发送"}
                </Button>
            )}
        </div>
    )
}

function InstructionForm({
    hasThread,
    instructions,
    context,
    updateInstruction,
    pending,
    disabled,
    model,
    targetTitle,
    limited,
    standaloneOnly,
    scopeLocked,
    onRestrictTarget,
    instructionRef,
    promptOnly,
    onExpand,
    onCollapse,
    onClearTarget,
    onCancel,
    onEditAfterError,
    consultation,
    sourceIssue,
    onChooseSources,
    failure,
    scopeNotice,
    onSubmit,
}: InstructionFormProps) {
    const typed = useStore(instructions)
    const instruction = context.suggestion ?? typed
    const limitIssue = instructionLimitIssue(instruction)
    const sendDisabled = !instruction.trim() || !!limitIssue || !model.current || !!model.issue || disabled
        || pending
    return (
        <form
            className="grid max-h-[calc(100%-6rem)] shrink-0 grid-cols-1 gap-2 overflow-y-auto px-3 py-2"
            onSubmit={(event) => {
                event.preventDefault()
                if (!sendDisabled) onSubmit(instruction, () => updateInstruction(""))
            }}
        >
            <div className="workspace-instruction-options grid min-w-0 grid-cols-1 gap-1.5 empty:hidden">
                {targetTitle && (
                    <div className="flex items-center justify-between gap-2 rounded-md bg-muted/50 px-2 py-1 text-label">
                        <span id="workspace-edit-target" className="min-w-0 wrap-anywhere">{limited ? "仅限" : "本轮关注"}「{targetTitle}」</span>
                        <Button type="button" size="xs" variant="outline" disabled={scopeLocked || pending} onClick={onRestrictTarget}
                            aria-pressed={limited}>{limited ? "解除限制" : "仅限此组件"}</Button>
                        <Button type="button" size="xs" variant="ghost" disabled={scopeLocked || pending} onClick={onClearTarget}>
                            取消选中
                        </Button>
                    </div>
                )}
                {consultation && <p role="status" className="text-label text-muted-foreground">当前仅可对话，不会查询记录或修改工作台。</p>}
                {standaloneOnly && <p role="status" className="text-label text-muted-foreground">未选齐工作台数据源，本轮仅可独立查询。</p>}
                {scopeNotice && <p role="status" className="text-label text-warning">{scopeNotice}</p>}
                <AssistantSelection context={context} disabled={scopeLocked || pending} />
                <AssistantRecovery context={context} sourceIssue={sourceIssue} failure={failure} disabled={scopeLocked || pending}
                    onSources={onChooseSources} retry={consultation || standaloneOnly || !model.current || model.issue ? undefined : {
                        prompt: instruction,
                        fill(value) {
                            updateInstruction(value)
                            onEditAfterError?.()
                            instructionRef.current?.focus()
                        },
                        send: value => onSubmit(value, () => updateInstruction("")),
                    }} />
                {hasThread && (
                    <div className="flex justify-end">
                        <Button type="button" size="xs" variant="ghost" disabled={disabled || pending} onClick={() => context.startOver()}>新对话</Button>
                    </div>
                )}
                {limitIssue && <p role="alert" id="workspace-instruction-limit" className="text-label text-warning">{limitIssue}</p>}
            </div>
            <div className="workspace-instruction flex min-w-0 flex-col gap-1 rounded-xl border border-input bg-card p-1.5 transition-shadow has-[textarea:focus-visible]:border-ring has-[textarea:focus-visible]:ring-2 has-[textarea:focus-visible]:ring-ring/30">
                <Button
                    className="workspace-open-chat hidden"
                    type="button"
                    size="icon"
                    variant="ghost"
                    aria-label="查看 AI 对话与模型"
                    onClick={onExpand}
                >
                    <MessagesSquare aria-hidden="true" />
                </Button>
                <Textarea
                    ref={instructionRef}
                    className="min-h-12 min-w-0 max-h-36 resize-none rounded-none border-0 bg-transparent px-1.5 py-1 shadow-none focus-visible:ring-0 dark:bg-transparent"
                    aria-label="描述工作台需求"
                    aria-invalid={!!limitIssue}
                    aria-describedby={limitIssue ? "workspace-instruction-limit" : targetTitle ? "workspace-edit-target" : undefined}
                    value={instruction}
                    onFocus={promptOnly ? onExpand : undefined}
                    enterKeyHint="send"
                    aria-keyshortcuts="Enter"
                    onKeyDown={(event) => handlePromptKey(event, () => event.currentTarget.form?.requestSubmit(), onCollapse)}
                    onChange={(event) => {
                        context.edited()
                        updateInstruction(event.target.value)
                        onEditAfterError?.()
                    }}
                    placeholder={limited ? "描述这个组件需要怎样修改…" : "继续查询或调整工作台…"}
                    rows={2}
                    disabled={disabled || pending}
                />
                <InstructionActions
                    model={model} targetTitle={limited ? targetTitle : undefined} pending={pending} onCancel={onCancel}
                    disabled={sendDisabled} failure={instruction.trim() ? failure : undefined}
                />
            </div>
        </form>
    )
}
