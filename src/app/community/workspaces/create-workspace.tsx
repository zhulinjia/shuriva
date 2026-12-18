import { labelSources } from "@shared/datasource-labels"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import { SqlButton } from "./database/button"
import { ApiActionLauncher } from "./api-actions/launcher"
import { SqlHost, sqlTargets } from "./database/host"
import { useLayoutEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { useLocation } from "react-router"
import { useQuery } from "@tanstack/react-query"
import { CreateEntry, type CreateFeedback } from "@/components/create/create-entry"
import { useAssistantContext } from "./use-assistant-context"
import { MobileNavigation } from "../layout/community-sidebar"
import { AssistantDiagnostic, AssistantRunDetails, PendingAssistantRun } from "./assistant-diagnostic"
import { AssistantResults, AssistantSelection } from "./assistant-results"
import type { AssistantBlock, AssistantTurn } from "@shared/schemas/assistant-turn"
import { AiModelSelect } from "../ai/ai-model-select"
import { useAiModelSelection } from "../ai/use-ai-model-selection"
import { datasourceListQuery } from "../queries"
import type { WorkspaceInputs } from "./workspace-inputs"
import { useAssistantTurn, type AssistantReply } from "./use-assistant-turn"
import { CreateSetupDialog, type SetupAction } from "./create-setup-dialog"

type Props = {
    inputs: WorkspaceInputs
    onPendingChange: (pending: boolean) => void
    onCreated: (draft: Extract<AssistantBlock, { kind: "draft" }>, answer: AssistantReply, ids: string[], model: AssistantTurn["aiModel"]) => void
    onDirtyChange: (dirty: boolean) => void
    onManualCreated: (document: WorkspaceDocument) => void
}

function useSourceSelection(initial: string[]) {
    const sources = useQuery(datasourceListQuery)
    const [selectedIds, setSelectedIds] = useState(initial)
    const entries = labelSources(sources.data ?? [])
    const selected = entries.filter((source) => selectedIds.includes(source.id))
    let status: string | undefined
    if (sources.fetchStatus === "paused") status = "当前离线"
    else if (sources.isError) status = "重试读取数据源"
    else if (sources.isPending) status = "正在读取数据源…"
    else if (selected.length !== selectedIds.length) status = "重新选择数据源"
    return { entries, selected, selectedIds, setSelectedIds, status, ready: !selectedIds.length || !status }
}

function modelIssue({ providers, options, current }: ReturnType<typeof useAiModelSelection>): CreateFeedback | null {
    if (providers.fetchStatus === "paused") return { action: null, message: "当前离线，请在网络恢复后重试。" }
    if (providers.isError) return { action: null, message: "模型列表读取失败，请重试读取模型。" }
    if (providers.isPending) return { action: null, message: "正在读取模型，请稍后重试。" }
    if (options.length && !current) return { action: null, message: "请选择一个已启用的生成模型。" }
    return null
}

function useCreation(inputs: WorkspaceInputs) {
    const location = useLocation()
    const [start] = useState(() => inputs.readCreation(location.state?.request))
    const aiModel = useAiModelSelection(undefined, true, start.choice)
    const modelRef = useRef<HTMLSelectElement>(null)
    const sources = useSourceSelection(start.sourceIds)
    const sql = sqlTargets(sources.entries, sources.selectedIds)
    const turn = useAssistantTurn(JSON.stringify([sources.selectedIds, aiModel.current?.value]))
    // The saved selection remains valid while the model directory is loading. Submission still requires a current match.
    const chosenModel = aiModel.choice && aiModel.choice !== "reselect" ? aiModel.choice.model : null
    const context = useAssistantContext(JSON.stringify(sources.selectedIds), JSON.stringify(chosenModel), start.context)
    const [prompt, setPrompt] = useState(start.prompt)
    const [subject, setSubject] = useState(start.subject)
    useLayoutEffect(() => {
        inputs.rememberCreation({ prompt, sourceIds: sources.selectedIds, choice: aiModel.choice, context: context.resume, subject })
    }, [inputs, prompt, sources.selectedIds, aiModel.choice, context.resume, subject])
    const inputRef = useRef<HTMLTextAreaElement>(null)
    useLayoutEffect(() => {
        if (start.subject) inputRef.current?.focus()
    }, [start.subject])
    const resultsRef = useRef<HTMLDivElement>(null)
    useLayoutEffect(() => {
        const results = resultsRef.current
        if (!results) return
        // Reveal only the newly delivered reply, without moving keyboard focus or following subsequent edits.
        const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches
        results.scrollIntoView({ block: "start", inline: "nearest", behavior: reduced ? "instant" : "smooth" })
    }, [context.reply?.requestId])
    function updatePrompt(value: string) {
        setPrompt(value)
        turn.reset()
        setFeedback(null)
    }
    const [setup, setSetup] = useState<SetupAction | null>(null)
    function openSources() {
        setSetup(sources.status || sources.entries.length ? "picker" : "source")
    }
    const [feedback, setFeedback] = useState<CreateFeedback | "model" | null>(null)
    const issue = modelIssue(aiModel)
    const turnError: CreateFeedback | null = turn.error ? {
        action: null,
        message: `${turn.error} 当前输入已保留。`,
        details: <AssistantDiagnostic diagnostic={turn.diagnostic} />,
    } : null

    return {
        sources, sql, aiModel, modelRef, turn, context, prompt, subject, setSubject, inputRef, resultsRef,
        updatePrompt, setup, setSetup, openSources, feedback, setFeedback, issue, turnError,
    }
}

type Creation = ReturnType<typeof useCreation>

function submitCreation(prompt: string, creation: Creation, { inputs, onCreated }: Props) {
    const { turn, context, aiModel, subject, sources, modelRef, setFeedback, setSetup, openSources, issue, updatePrompt } = creation
    const instruction = prompt.trim()
    setFeedback(null)
    if (!instruction) {
        setFeedback({ action: "prompt", message: "先描述你想完成的业务任务，再发送。" })
    } else if (!sources.ready) {
        openSources()
    } else if (issue) {
        setFeedback("model")
        modelRef.current?.focus()
    } else if (!aiModel.current) {
        setSetup("model")
    } else {
        const model = aiModel.current.value
        const input = {
            instruction,
            // Signed page references already bind the source and table selected in the structure browser.
            tableTarget: subject && !context.next?.pageRef && !context.next?.objectRef && sources.selectedIds[0] ? { sourceId: sources.selectedIds[0], tableName: subject } : undefined,
            datasourceIds: sources.selectedIds, aiModel: model, continuation: context.next,
        }
        void turn.submit({ surface: "create", ...input }, (response) => {
            const draft = response.blocks.find((block) => block.kind === "draft")
            if (draft) {
                inputs.rememberCreation({ prompt: "", sourceIds: [] })
                onCreated(draft, response, sources.selectedIds, model)
            } else {
                context.remember(response)
                if (response.blocks.some((block) => block.kind === "evidence") || sources.selectedIds.length) {
                    updatePrompt("")
                }
            }
        }, context.invalidate)
    }
}


function CreationReply({ context, turn, resultsRef, subject, prompt, inputRef, updatePrompt }: Creation) {
    if (!context.reply) return null
    return (
        <div className="rounded-lg border border-border bg-card p-4" key={context.reply.requestId}>
            <div className="mb-2 flex items-center gap-2">
                <MobileNavigation />
                <p className="min-w-0 text-caption text-muted-foreground wrap-anywhere">
                    {turn.error || turn.processing ? "上一轮回复" : "回复"} · {context.reply.instruction}
                </p>
                <AssistantRunDetails requestId={context.reply.requestId} traceId={context.reply.traceId} />
            </div>
            <div ref={resultsRef} className="scroll-mt-10 scroll-mb-6">
                <AssistantResults
                    blocks={context.reply.blocks}
                    controls={{
                        context, disabled: turn.processing, hasTableTarget: !!subject, inputEmpty: !prompt,
                        onSelect() { inputRef.current?.focus() },
                        onFill(label) {
                            // A suggested answer is provisional. Editing it must restore the original table scope.
                            updatePrompt(label)
                            inputRef.current?.focus()
                        },
                    }}
                />
            </div>
        </div>
    )
}

function SourceSetup({ creation, onDirtyChange, onPendingChange }: {
    creation: Creation
} & Pick<Props, "onDirtyChange" | "onPendingChange">) {
    const { setup, sources, aiModel, setSetup, setSubject, context, turn } = creation
    if (!setup) return null
    return (
        <CreateSetupDialog
            initial={setup}
            selectedIds={sources.selectedIds}
            providers={aiModel.providers.data}
            onDirtyChange={onDirtyChange}
            onPendingChange={onPendingChange}
            onClose={() => setSetup(null)}
            onConfirm={(ids) => {
                if (JSON.stringify(ids) === JSON.stringify(sources.selectedIds)) return
                setSubject(undefined)
                sources.setSelectedIds(ids)
                context.clear()
                turn.reset()
            }}
        />
    )
}

export function CreateWorkspace(props: Props) {
    const { inputs, onManualCreated, onDirtyChange, onPendingChange } = props
    const creation = useCreation(inputs)
    const {
        sources, sql, aiModel, modelRef, turn, context, prompt, subject, setSubject, inputRef,
        updatePrompt, setSetup, openSources, feedback, setFeedback, issue, turnError,
    } = creation
    return (
        <SqlHost value={{ ...sql,
            disabled: turn.processing, apply: onManualCreated }}>
            <CreateEntry
                navigation={<MobileNavigation />}
                databaseControl={<>
                    {(!sources.selectedIds.length || sql.selected) && <SqlButton />}
                    <ApiActionLauncher sources={sources.selectedIds.length ? sources.selected : sources.entries}
                        disabled={turn.processing} apply={onManualCreated} />
                </>}
                promptValue={prompt}
                inputRef={inputRef}
                selection={<>
                    {turn.pendingRequestId && <PendingAssistantRun key={turn.pendingRequestId} requestId={turn.pendingRequestId} />}
                    {subject && !context.selected && (
                        <div className="flex items-center gap-2 py-1 text-label">
                            <span className="truncate">目标表 · {subject}</span>
                            <Button type="button" variant="ghost" size="xs" disabled={turn.processing} onClick={() => {
                                setSubject(undefined)
                                context.clear()
                                turn.reset()
                                inputRef.current?.focus()
                            }}>移除目标表</Button>
                        </div>
                    )}
                    <AssistantSelection context={context} disabled={turn.processing} />
                </>}
                onPromptChange={(value, origin) => {
                    if (origin === "input") context.edited()
                    updatePrompt(value)
                }}
                selectedSources={sources.selected}
                allSources={sources.entries}
                sourceStatus={sources.status}
                feedback={feedback === "model" ? issue : feedback ?? (turnError || null)}
                generating={turn.processing}
                modelControl={
                    <AiModelSelect
                        {...aiModel}
                        ref={modelRef}
                        variant="compact"
                        disabled={turn.processing}
                        recovery={turn.action}
                        setSelection={(value) => {
                            aiModel.setSelection(value)
                            setFeedback(null)
                        }}
                        onOpenSettings={() => {
                            setFeedback(null)
                            setSetup("model")
                        }}
                    />
                }
                onOpenSources={openSources}
                onAddSource={() => setSetup("source")}
                onSubmit={value => submitCreation(value, creation, props)}
                submitLabel="发送"
                retry={!!turn.diagnostic?.retryable}
                submitDisabled={!!context.warning?.expiredLabel || (!!subject && sources.selectedIds.length !== 1)}
                onCancel={turn.cancel}
                reply={context.reply && <CreationReply {...creation} />}
                contextNote="AI 会收到你的需求和按需提供的已授权表或接口结构。查询记录仅向你展示，不发送给 AI。"
            />
            <SourceSetup creation={creation} onDirtyChange={onDirtyChange} onPendingChange={onPendingChange} />
        </SqlHost>
    )
}
