import { ArrowRight, ChartColumn, ChevronDown, Database, Loader2, Lock, Table2, TriangleAlert, Users } from "lucide-react"
import { useState } from "react"
import type { ReactNode, RefObject } from "react"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"

export type CreateFeedback = {
    message: string
    details?: ReactNode
    action: "prompt" | "sources" | "add" | null
}

type ExampleScenario = {
    title: string
    description: string
    prompt: string
    icon: typeof Table2
}

const EXAMPLES: readonly ExampleScenario[] = [
    {
        title: "订单管理",
        description: "订单号搜索、订单状态筛选",
        prompt: "创建一个订单管理工作台，可以搜索订单号，按订单状态筛选。",
        icon: Table2,
    },
    {
        title: "客户管理",
        description: "客户资料搜索、详情查看",
        prompt: "创建一个客户管理工作台，可以按姓名搜索客户，点击一行查看客户详情。",
        icon: Users,
    },
    {
        title: "订阅分析",
        description: "订阅状态筛选、到期区间查询",
        prompt: "创建一个订阅分析工作台，可以按订阅状态和到期日期区间筛选会员。",
        icon: ChartColumn,
    },
]

type CreateEntrySource = { id: string; name: string }

type CreateEntryProps = {
    promptValue: string
    inputRef: RefObject<HTMLTextAreaElement | null>
    navigation?: ReactNode
    databaseControl?: ReactNode
    selection?: ReactNode
    onPromptChange: (value: string, origin: "input" | "example") => void
    selectedSources: readonly CreateEntrySource[]
    allSources: readonly CreateEntrySource[]
    feedback: CreateFeedback | null
    onOpenSources: () => void
    onAddSource: () => void
    onSubmit: (prompt: string) => void
    contextNote: string
    generating?: boolean
    modelControl?: ReactNode
    sourceStatus?: string
    submitLabel?: string
    submitDisabled?: boolean
    onCancel?: () => void
    retry?: boolean
    reply?: ReactNode
}

export function CreateEntry({
    promptValue,
    inputRef: promptRef,
    navigation,
    databaseControl,
    selection,
    onPromptChange,
    selectedSources,
    allSources,
    feedback,
    onOpenSources,
    onAddSource,
    onSubmit,
    contextNote,
    generating = false,
    modelControl,
    sourceStatus,
    submitLabel = "开始构建工作台",
    submitDisabled = false,
    onCancel,
    retry,
    reply,
}: CreateEntryProps) {
    const [preview, setPreview] = useState("")
    const [previous, setPrevious] = useState<string>()

    function applyExample(prompt: string, undo = false) {
        const input = promptRef.current
        if (!input) return
        setPreview("")
        setPrevious(undo ? undefined : input.value)
        input.focus()
        onPromptChange(prompt, "example")
    }

    function submit() {
        const input = promptRef.current
        if (!input || generating || submitDisabled) return
        if (!input.value.trim()) input.focus()
        setPreview("")
        setPrevious(undefined)
        onSubmit(input.value)
    }

    const descriptionId = feedback?.action === "prompt" ? "create-prompt-feedback" : undefined

    return (
        <div className="mx-auto w-full max-w-5xl px-4 pt-5 pb-6 sm:px-6 lg:pt-8">
            {reply ?? (
                <header className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                        {navigation}
                        <h1 className="text-2xl font-semibold tracking-tight max-[360px]:text-xl">想了解什么业务数据？</h1>
                    </div>
                    <span className="text-label text-muted-foreground">可以先提问，看到结果后再保存为工作台。</span>
                </header>
            )}

            <section
                className={cn(reply && "sticky bottom-2 z-10 max-h-[calc(100dvh-5rem)] overflow-y-auto", "@container mt-4 rounded-xl border border-border bg-card px-4 pt-4 pb-3 shadow-raised has-[textarea:focus]:border-ring has-[textarea:focus]:ring-3 has-[textarea:focus]:ring-ring/20 sm:px-5 sm:pt-5 sm:pb-4")}
                aria-labelledby="create-prompt-label"
            >
                <div className="flex items-center justify-between gap-3">
                    <label id="create-prompt-label" htmlFor="create-prompt" className="text-base font-semibold text-foreground">
                        描述你想完成的业务任务
                    </label>
                    <span className="hidden text-label text-muted-foreground @xl:block">Ctrl / ⌘ + Enter 提交</span>
                </div>
                <textarea
                    id="create-prompt"
                    ref={promptRef}
                    value={promptValue}
                    readOnly={generating}
                    onChange={(event) => {
                        setPreview("")
                        setPrevious(undefined)
                        onPromptChange(event.target.value, "input")
                    }}
                    onKeyDown={(event) => {
                        if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && !event.nativeEvent.isComposing && !event.repeat) {
                            event.preventDefault()
                            submit()
                        }
                    }}
                    rows={reply ? 1 : 3}
                    placeholder={reply ? "继续提问，或说明想怎样使用这些数据…" : "例如，介绍这个数据库的用途，或创建一个可按状态筛选订单的工作台。"}
                    aria-invalid={feedback?.action === "prompt"}
                    aria-describedby={descriptionId}
                    className={cn(reply ? "min-h-10 max-h-24" : "min-h-20 max-h-64", "mt-2 block w-full resize-none bg-transparent text-base leading-relaxed text-foreground outline-none field-sizing-content placeholder:text-muted-foreground sm:text-body")}
                />

                {preview && (
                    <div className="my-2 space-y-2 rounded-md bg-muted p-3 text-label">
                        <p>{preview}</p>
                        <div className="flex flex-wrap gap-2">
                            <Button type="button" size="sm" onClick={() => applyExample(`${promptRef.current?.value ?? ""}\n${preview}`)}>追加到末尾</Button>
                            <Button type="button" size="sm" variant="outline" onClick={() => applyExample(preview)}>替换原文</Button>
                            <Button type="button" size="sm" variant="ghost" onClick={() => setPreview("")}>取消</Button>
                        </div>
                    </div>
                )}
                {!preview && previous !== undefined && (
                    <Button type="button" size="xs" variant="link" onClick={() => applyExample(previous, true)}>撤销示例</Button>
                )}
                {selection}
                {feedback && <EntryFeedback feedback={feedback} onOpenSources={onOpenSources} onAddSource={onAddSource} />}

                <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border pt-3 @xl:flex-nowrap">
                    <EntrySourceButton
                        selectedSources={selectedSources}
                        allSources={allSources}
                        onOpenSources={onOpenSources}
                        generating={generating}
                        sourceStatus={sourceStatus}
                    />
                    {modelControl}
                    {databaseControl}
                    {generating && onCancel && <Button type="button" variant="outline" onClick={onCancel}>取消请求</Button>}
                    <Button type="button" size="lg" className="w-full px-4 @xl:ml-auto @xl:w-auto" onClick={submit} disabled={generating || submitDisabled}>
                        {generating ? "正在处理…" : retry ? "重试本次请求" : submitLabel}
                        {generating ? <Loader2 className="animate-spin" aria-hidden="true" /> : <ArrowRight aria-hidden="true" />}
                    </Button>
                </div>
            </section>
            <p className="mt-2.5 flex items-start gap-1.5 text-label leading-relaxed text-muted-foreground">
                <Lock className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                {contextNote}
            </p>

            {!reply && <ExampleScenarios generating={generating} applyExample={(example) => {
                if (!promptRef.current?.value.trim()) return applyExample(example)
                setPreview(example)
                promptRef.current.focus()
            }} />}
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
            variant="outline"
            size="lg"
            className="min-w-0 max-w-full flex-1 bg-card @sm:max-w-52 @sm:flex-initial"
            onClick={onOpenSources}
            disabled={generating}
            aria-haspopup="dialog"
            title={names || undefined}
            aria-label={names && !sourceStatus ? `已选择 ${selectedSources.length} 个数据源，${names}，更改选择` : undefined}
        >
            <Database aria-hidden="true" />
            <span className="truncate">{sourceStatus ?? (names ? label : allSources.length ? "选择数据源" : "添加数据源")}</span>
            {names && <ChevronDown className="ml-auto text-muted-foreground" aria-hidden="true" />}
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

function ExampleScenarios({ generating, applyExample }: { generating: boolean; applyExample: (prompt: string) => void }) {
    return (
        <section className="mt-6" aria-labelledby="create-examples-heading">
            <div className="flex flex-wrap items-end justify-between gap-2">
                <div>
                    <h2 id="create-examples-heading" className="text-section-title font-semibold text-foreground">
                        从一个业务场景开始
                    </h2>
                    <p className="mt-1 text-caption text-muted-foreground">选择示例后可继续编辑</p>
                </div>
                <span className="text-caption text-muted-foreground">示例不会替你执行查询</span>
            </div>

            <div className="mt-3 grid gap-3 min-[700px]:grid-cols-3">
                {EXAMPLES.map((example) => {
                    const Icon = example.icon

                    return (
                        <button
                            key={example.title}
                            type="button"
                            disabled={generating}
                            onClick={() => applyExample(example.prompt)}
                            className={cn(
                                "rounded-lg border border-border bg-card p-4 text-left transition-colors",
                                "enabled:hover:border-primary/20 enabled:hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-50",
                            )}
                        >
                            <span className="inline-flex text-primary">
                                <Icon className="size-4" aria-hidden="true" />
                            </span>
                            <strong className="ml-2 align-top text-card-title font-medium text-foreground">{example.title}</strong>
                            <p className="mt-1 text-caption leading-relaxed text-muted-foreground">{example.description}</p>
                        </button>
                    )
                })}
            </div>
        </section>
    )
}
