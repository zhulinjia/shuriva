import { ArrowUp, ChevronDown, Database, Info, RotateCw, Square, SquarePen, TriangleAlert } from "lucide-react"
import { ExampleScenarios } from "./example-scenarios"
import { useEventCallback } from "@/components/ui/use-event-callback"
import type { ReactNode, RefObject } from "react"
import { cn } from "@/lib/utils"
import { handlePromptKey } from "@/components/common/prompt-keyboard"
import { Button } from "@/components/ui/button"

export type CreateFeedback = {
    message: string
    details?: ReactNode
    action: "prompt" | "sources" | "add" | null
}

type CreateEntrySource = { id: string; name: string }

type CreateEntryProps = {
    promptValue: string
    inputRef: RefObject<HTMLTextAreaElement | null>
    navigation?: ReactNode
    apiControl?: ReactNode
    selection?: ReactNode
    onPromptChange: (value: string, origin: "input" | "example") => void
    selectedSources: readonly CreateEntrySource[]
    allSources: readonly CreateEntrySource[]
    feedback: CreateFeedback | null
    onOpenSources: () => void
    onAddSource: () => void
    onSubmit: (prompt: string) => void
    contextNote: string
    guidance: string
    generating?: boolean
    modelControl?: ReactNode
    sourceStatus?: string
    submitDisabled?: boolean
    onCancel: () => void
    retry?: boolean
    conversation?: ReactNode
    conversationNotice?: string
    onStartOver: () => void
}

function CreationHeading({ navigation, guidance }: Pick<CreateEntryProps, "navigation" | "guidance">) {
    return <header className="mb-6 text-center sm:mb-8">
        <div className="absolute top-4 left-4">{navigation}</div>
        <svg viewBox="0 0 80 56" aria-hidden="true" className="mx-auto mb-4 w-16 text-primary sm:w-20" fill="none">
            <path d="m15 38 25 13 25-13" stroke="currentColor" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" />
            <path d="m15 28 25 13 25-13" stroke="var(--chart-3)" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" />
            <path d="M15 16 38 4q2-1 4 0l23 12q3 2 0 4L42 32q-2 1-4 0L15 20q-3-2 0-4Z" fill="currentColor" />
            <path d="m32 18 8-4 8 4-8 4Z" fill="var(--primary-foreground)" />
            <path d="M68 3v8m-4-4h8" stroke="var(--chart-3)" strokeWidth="2.5" strokeLinecap="round" />
            <circle cx="6" cy="33" r="2.5" fill="var(--chart-2)" />
        </svg>
        <h1 className="text-display font-semibold text-primary sm:text-4xl">想看什么数据？</h1>
        <p role="status" className="mt-3 text-body text-balance text-muted-foreground sm:text-card-title">{guidance}</p>
    </header>
}

export function CreateEntry({
    inputRef: promptRef, promptValue, navigation, selection, onPromptChange, feedback,
    onOpenSources, onAddSource, onSubmit, guidance, generating = false, submitDisabled = false,
    conversation, conversationNotice, onStartOver, ...controls
}: CreateEntryProps) {
    const applyExample = useEventCallback((value: string) => {
        onPromptChange(value, "example")
        promptRef.current?.focus()
    })

    function submit() {
        const input = promptRef.current
        if (!input || generating || submitDisabled) return
        if (!input.value.trim()) input.focus()
        onSubmit(input.value)
    }

    return (
        <div className={cn("relative mx-auto w-full", conversation
            ? "flex h-dvh min-h-0 flex-col"
            : "max-w-[54rem] px-4 pt-[clamp(2.5rem,9svh,5rem)] pb-8 sm:px-6 md:pt-[clamp(2rem,14svh,10rem)]")}>
            {conversation ? (
                <header className="grid shrink-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center px-4 sm:px-7">
                    <div className="mr-2 empty:hidden">{navigation}</div>
                    <h1 className="col-start-2 flex h-14 items-center text-base font-semibold text-primary sm:h-16 sm:text-section-title">新建工作台</h1>
                    <Button type="button" variant="ghost" size="sm" disabled={generating}
                        className="col-start-3 ml-auto rounded-full px-3 text-body text-primary" onClick={onStartOver}>
                        <SquarePen aria-hidden="true" />新对话
                    </Button>
                    {conversationNotice && <p className="col-start-2 col-end-4 text-label text-muted-foreground">{conversationNotice}</p>}
                </header>
            ) : <CreationHeading navigation={navigation} guidance={guidance} />}
            {conversation}
            <div className={conversation ? "mx-auto w-full max-w-[54rem] shrink-0 px-3 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6 sm:pb-5" : undefined}>
                <section
                    className={cn("@container rounded-[1.4rem] border bg-card px-3 pt-4 pb-3 shadow-raised transition-colors has-[textarea:focus]:border-primary/50 sm:px-4 sm:pt-5 sm:pb-4",
                        conversation && "max-h-[45dvh] overflow-y-auto pb-2.5 sm:pt-4 sm:pb-3")}
                    aria-labelledby="create-prompt-label"
                >
                    <label id="create-prompt-label" htmlFor="create-prompt" className="sr-only">描述你想完成的业务任务</label>
                    <textarea
                        id="create-prompt"
                        ref={promptRef}
                        value={generating && conversation ? "" : promptValue}
                        readOnly={generating}
                        onChange={(event) => onPromptChange(event.target.value, "input")}
                        onKeyDown={(event) => handlePromptKey(event, submit)}
                        rows={conversation ? 1 : 3}
                        placeholder={generating ? "正在处理…" : conversation ? "继续提问…" : "例如，本周每天有多少人注册？"}
                        aria-invalid={feedback?.action === "prompt"}
                        aria-describedby={feedback?.action === "prompt" ? "create-prompt-feedback" : undefined}
                        enterKeyHint="send"
                        aria-keyshortcuts="Enter"
                        className={cn("block w-full resize-none bg-transparent px-1.5 text-base leading-relaxed text-foreground caret-primary outline-none field-sizing-content placeholder:text-muted-foreground sm:px-2",
                            conversation ? "min-h-8 max-h-[min(8rem,20dvh)]" : "min-h-20 max-h-64 sm:min-h-24")}
                    />
                    {selection}
                    {feedback && <EntryFeedback feedback={feedback} onOpenSources={onOpenSources} onAddSource={onAddSource} />}

                    <EntryCommands
                        {...controls}
                        generating={generating}
                        onOpenSources={onOpenSources}
                        submitDisabled={submitDisabled}
                        submit={submit}
                    />
                </section>
                {!conversation && <ExampleScenarios generating={generating} applyExample={applyExample} />}
            </div>
        </div>
    )
}

function EntryCommands({
    generating, submitDisabled = false, retry, submit, onCancel,
    onOpenSources, selectedSources, allSources, sourceStatus, modelControl, apiControl, contextNote,
}: Pick<CreateEntryProps, "generating" | "submitDisabled" | "retry" | "onCancel" | "onOpenSources" |
    "selectedSources" | "allSources" | "sourceStatus" | "modelControl" | "apiControl" | "contextNote"> & {
    submit: () => void
}) {
    const label = generating ? "取消请求" : retry ? "重试本次请求" : "发送"
    const Icon = generating ? Square : retry ? RotateCw : ArrowUp
    return (
        <div className="mt-3 flex flex-wrap items-center gap-1 @sm:gap-2">
            <EntrySourceButton
                selectedSources={selectedSources}
                allSources={allSources}
                onOpenSources={onOpenSources}
                generating={generating}
                sourceStatus={sourceStatus}
            />
            <span aria-hidden className="hidden h-4 w-px bg-border @sm:block" />
            <div className="flex min-w-24 flex-1 items-center gap-1">
                {modelControl}
                <span title={contextNote} role="img" aria-label={contextNote} className="grid size-9 shrink-0 place-items-center text-muted-foreground">
                    <Info className="size-4" aria-hidden="true" />
                </span>
            </div>
            {apiControl}
            <Button type="button" size="icon" className="ml-auto size-10 rounded-full"
                onClick={generating ? onCancel : submit} disabled={!generating && submitDisabled}
                onKeyDown={(event) => {
                    // The focused button changes from send to stop while Enter may still be held.
                    if (event.key === "Enter" && event.repeat) event.preventDefault()
                }}
                aria-label={label} title={label}>
                <Icon className={generating ? "size-4 fill-current" : "size-5"} aria-hidden="true" />
            </Button>
        </div>
    )
}

function EntrySourceButton({
    selectedSources,
    allSources,
    onOpenSources,
    generating,
    sourceStatus,
}: Pick<CreateEntryProps, "selectedSources" | "allSources" | "onOpenSources" | "generating" | "sourceStatus">) {
    const names = selectedSources.map((source) => source.name).join("、")
    const label = selectedSources.length === 1 ? names : `已选择 ${selectedSources.length} 个数据源`
    return (
        <Button
            type="button"
            variant="ghost"
            size="lg"
            className="min-w-0 max-w-[38%] gap-1 px-1 text-primary @sm:max-w-48 @sm:gap-1.5 @sm:px-2"
            onClick={onOpenSources}
            disabled={generating}
            aria-haspopup="dialog"
            title={names || undefined}
            aria-label={names && !sourceStatus ? `已选择 ${selectedSources.length} 个数据源，${names}，更改选择` : undefined}
        >
            <Database aria-hidden="true" />
            <span className="truncate">{sourceStatus ?? (names ? label : allSources.length ? "选择数据源" : "添加数据源")}</span>
            {names && <ChevronDown className="ml-auto size-3.5 text-muted-foreground" aria-hidden="true" />}
        </Button>
    )
}

function EntryFeedback({
    feedback,
    onOpenSources,
    onAddSource,
}: Pick<CreateEntryProps, "onOpenSources" | "onAddSource"> & { feedback: CreateFeedback }) {
    return (
        <div
            id="create-prompt-feedback"
            role="status"
            aria-live="polite"
            className="mt-2.5 flex flex-wrap items-center gap-2 rounded-lg border border-warning-border bg-warning-soft px-3 py-2 text-label text-warning"
        >
            <TriangleAlert className="size-4 shrink-0" aria-hidden="true" />
            <div className="min-w-0 flex-1 leading-relaxed wrap-anywhere">{feedback.message}{feedback.details}</div>
            {feedback.action === "sources" ? (
                <Button type="button" variant="outline" size="xs" className="bg-card" onClick={onOpenSources}>
                    选择数据源
                </Button>
            ) : null}
            {feedback.action === "add" ? (
                <Button type="button" variant="outline" size="xs" className="bg-card" onClick={onAddSource}>
                    添加数据源
                </Button>
            ) : null}
        </div>
    )
}
