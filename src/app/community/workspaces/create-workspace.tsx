import { useDraftLog } from "./draft-log"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import { ApiActionLauncher } from "./api-actions/launcher"
import { SqlHost, sqlTargets } from "./database/host"
import { useEffectEvent, useLayoutEffect, useRef, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { onSourceScopeReset } from "../queries"
import { Button } from "@/components/ui/button"
import { useLocation } from "react-router"
import { CreateEntry, type CreateFeedback } from "@/components/create/create-entry"
import { selectedTable } from "./assistant-controls"
import { useAssistantContext } from "./use-assistant-context"
import { MobileNavigation } from "../layout/community-sidebar"
import { AssistantDiagnostic } from "./assistant-diagnostic"
import { AssistantRecovery } from "./assistant-recovery"
import { AssistantSelection } from "./assistant-results"
import { CreationThread } from "./creation-thread"
import { restoredHistory, resumedMessage, type CreationAnswer } from "./creation-history"
import type { AssistantBlock, AssistantTurn } from "@shared/schemas/assistant-turn"
import { AiModelSelect } from "../ai/ai-model-select"
import { useAiModelSelection } from "../ai/use-ai-model-selection"
import { useConfirmedTask, useSourceSelection, type SourceRequest } from "./use-creation-sources"
import type { WorkspaceInputs } from "./workspace-inputs"
import { instructionLimitIssue, sameSourceSelection, useAssistantTurn } from "./use-assistant-turn"
import { CreateSetupDialog, type SetupAction } from "./create-setup-dialog"

type Props = {
    inputs: WorkspaceInputs
    onPendingChange: (pending: boolean) => void
    onCreated: (draft: Extract<AssistantBlock, { kind: "draft" }>, answer: CreationAnswer, ids: string[], model: AssistantTurn["aiModel"]) => void
    onDirtyChange: (dirty: boolean) => void
    onManualCreated: (document: WorkspaceDocument) => void
}

function useCreation(inputs: WorkspaceInputs) {
    const location = useLocation()
    const { id: draftId } = useDraftLog()
    const [start] = useState(() => inputs.readCreation(location.key, location.state?.request))
    const aiModel = useAiModelSelection(undefined, true, start.choice)
    const modelRef = useRef<HTMLSelectElement>(null)
    const sources = useSourceSelection(start.sourceIds)
    const sourceScope = JSON.stringify(sources.changed ? [] : sources.selectedIds)
    const { modelScope } = aiModel
    const turn = useAssistantTurn(JSON.stringify([sourceScope, modelScope]), start.thread)
    const context = useAssistantContext(sourceScope, modelScope, start.context, "create", turn.newConversation)
    const client = useQueryClient()
    // A referenced suggestion lives only as long as its selection. Only typed text is a draft.
    const [typed, setTyped] = useState(start.prompt)
    const prompt = context.suggestion ?? typed
    const [subject, setSubject] = useState(start.subject)
    const [limited, setLimited] = useState(!!start.limited)
    if (sources.changed && subject) {
        if (limited) context.invalidate("", "上次选择的表")
        setSubject(undefined)
    }
    useLayoutEffect(() => {
        inputs.rememberCreation(location.key, { draftId, prompt: typed, sourceIds: sources.selectedIds, choice: aiModel.choice, context: context.resume, subject, limited, thread: turn.thread })
    }, [inputs, location.key, draftId, typed, sources.selectedIds, aiModel.choice, context.resume, subject, limited, turn.thread])
    const inputRef = useRef<HTMLTextAreaElement>(null)
    useLayoutEffect(() => {
        if (start.subject) inputRef.current?.focus()
    }, [start.subject])
    function updatePrompt(value: string) {
        setTyped(value)
        turn.reset()
        setFeedback(null)
    }
    const [setup, setSetup] = useState<SetupAction | SourceRequest | null>(null)
    const resetSource = useEffectEvent((id: string) => {
        if (!sources.selectedIds.includes(id) && !turn.thread?.sourceIds.includes(id)) return
        turn.resetSource(sources.selectedIds.includes(id))
        context.forgetSource(limited && !!subject)
        setSubject(undefined)
        if (setup && typeof setup === "object") setSetup("picker")
    })
    useLayoutEffect(() => onSourceScopeReset((owner, id) => {
        if (owner === client) resetSource(id)
    }), [client])
    const modelKey = JSON.stringify(aiModel.current?.value ?? null)
    if (setup && typeof setup === "object" && (sources.changed || setup.instruction !== prompt.trim() || setup.modelKey !== modelKey)) {
        // Keep the picker and any connection draft open, but do not send under a changed model.
        setSetup("picker")
    }
    function openSources() {
        setSetup(sources.status || sources.entries.length ? "picker" : "source")
    }
    const [feedback, setFeedback] = useState<CreateFeedback | "model" | null>(null)
    const issue: CreateFeedback | null = aiModel.issue ? { action: null, message: aiModel.issue } : null
    const turnError: CreateFeedback | null = turn.error ? {
        action: null,
        message: prompt ? `${turn.error} 当前输入已保留。` : turn.error,
        details: <AssistantDiagnostic diagnostic={turn.diagnostic} />,
    } : null

    const consultation = !!turn.thread?.sourceIssue || !!context.warning?.expiredLabel || (!!subject && sources.selectedIds.length !== 1) ||
        (!!turn.thread && (sources.changed || !sources.selectedIds.length))
    return {
        consultation, sources, aiModel, modelRef, modelKey, turn, context, prompt, subject, setSubject, limited, setLimited, inputRef,
        updatePrompt, setup, setSetup, openSources, feedback, setFeedback, issue, turnError, entryKey: location.key,
    }
}

type Creation = ReturnType<typeof useCreation>

function creationGuidance({ sources, aiModel, issue, consultation }: Creation) {
    if (sources.offline || aiModel.providers.fetchStatus === "paused") return "当前离线，仍可填写需求。恢复连接后请核对数据源和模型。"
    if (consultation) return "当前可以继续对话。重新选择可用范围后才能查询或创建工作台。"
    if (sources.status || issue) return "可以先写下需求，稍后再发送。"
    if (!sources.entries.length) return aiModel.current
        ? "请先添加数据源，再发送需求。"
        : "添加数据源并配置模型后，就能用自然语言查询。"
    if (!aiModel.current) return sources.selected.length
        ? "请配置生成模型，已填写的需求会保留。"
        : "请选择数据源并配置生成模型，已填写的需求会保留。"
    if (!sources.selected.length) return "发送前请选择至少一个数据源。"
    return "先预览结果，再决定是否保存为工作台。"
}

function submitCreation(prompt: string, creation: Creation, { inputs, onCreated }: Props) {
    const { turn, context, aiModel, subject, limited, sources, modelRef, setFeedback, setSetup, openSources, issue, updatePrompt } = creation
    if (turn.processing) return
    const { consultation } = creation
    const instruction = prompt.trim()
    const limitIssue = instructionLimitIssue(instruction)
    setFeedback(null)
    if (!instruction) {
        setFeedback({ action: "prompt", message: "先描述你想完成的业务任务，再发送。" })
    } else if (limitIssue) {
        setFeedback({ action: "prompt", message: limitIssue })
    } else if (!sources.selectedIds.length && !consultation) {
        setSetup({ instruction, modelKey: creation.modelKey })
    } else if (sources.status && !consultation) {
        openSources()
    } else if (issue) {
        setFeedback("model")
        modelRef.current?.focus()
    } else if (!aiModel.current) {
        setSetup("model")
    } else {
        const model = aiModel.current.value
        const sourceId = (limited || !context.selected) && sources.selectedIds[0]
        const subjectTable = sourceId && typeof subject === "string" ? { sourceId, tableName: subject } : undefined
        const input = consultation ? { consultation: true as const, datasourceIds: sources.selected.map(source => source.id) } : {
            resumeTable: sourceId && limited && subject === true ? true as const : undefined,
            tableTarget: limited ? subjectTable : undefined,
            focus: limited && subject ? undefined : context.focus ?? subjectTable,
            datasourceIds: sources.selectedIds, continuation: context.next,
        }
        void turn.submit({ surface: "create", aiModel: model, instruction, ...input }, (response) => {
            const draft = response.blocks.find((block) => block.kind === "draft")
            if (draft) {
                const selected = limited && subject ? selectedTable(subject, sources.selectedIds[0]) :
                    context.selected?.limited ? { ...context.selected, fromChoice: false } : undefined
                // Keep the latest reference available for reload while the editor chunk loads.
                const { conversationId, dialogueRef, sourceIds, sealedTable } = response
                inputs.rememberCreation(creation.entryKey, {
                    prompt: "", sourceIds: sources.selectedIds, choice: aiModel.choice, subject, limited,
                    thread: { conversationId, dialogueRef, sourceIds, sealedTable }, context: context.resume,
                })
                onCreated(draft, { reply: response, history: restoredHistory(context.history, response.transcript), selected }, sources.selectedIds, model)
            } else {
                if (!limited && !consultation) creation.setSubject(undefined)
                context.remember(response)
                updatePrompt("")
            }
        }, () => {
            context.invalidate("", limited ? subject === true ? "上次选择的表" : subject : undefined)
            creation.setSubject(undefined)
        }, context.rememberFailure)
    }
}

function useSourceConfirmation(creation: Creation, props: Props) {
    const { sources, setup, setSubject, context, turn } = creation
    const confirm = useConfirmedTask(sources.selectedIds, task => {
        if (task.modelKey !== creation.modelKey || task.instruction !== creation.prompt.trim() || turn.processing) return
        submitCreation(task.instruction, creation, props)
    })

    return (ids: string[]) => {
        const unchanged = sameSourceSelection(sources.selectedIds, ids)
        if (!unchanged || turn.thread?.sourceIssue) turn.confirmSources()
        if (unchanged) return
        if (setup && typeof setup === "object" && ids.length && !sources.selectedIds.length) {
            confirm(setup, ids)
        }
        context.changeSources(ids, creation.limited && !!creation.subject)
        setSubject(undefined)
        sources.setSelectedIds(ids)
    }
}

function SourceSetup({ creation, onDirtyChange, onPendingChange, onConfirm }: {
    creation: Creation
    onConfirm: (ids: string[]) => void
} & Pick<Props, "onDirtyChange" | "onPendingChange">) {
    const { setup, sources, aiModel, setSetup } = creation
    if (!setup) return null
    return (
        <CreateSetupDialog
            initial={typeof setup === "object" ? "picker" : setup}
            continueTask={typeof setup === "object" ? setup.instruction : undefined}
            selectedIds={sources.selectedIds}
            providers={aiModel.providers.data}
            onDirtyChange={onDirtyChange}
            onPendingChange={onPendingChange}
            onClose={() => setSetup(null)}
            onConfirm={onConfirm}
        />
    )
}

export function CreateWorkspace(props: Props) {
    const { inputs, onManualCreated, onDirtyChange, onPendingChange } = props
    const creation = useCreation(inputs)
    const confirmSources = useSourceConfirmation(creation, props)
    const {
        sources, aiModel, modelRef, turn, context, prompt, subject, setSubject, limited, setLimited, inputRef,
        updatePrompt, setSetup, openSources, feedback, setFeedback, issue, turnError,
    } = creation
    // A failed first send may have an id for retry tracking but no exchange to display yet.
    const chatting = !!(context.reply || context.history.length || turn.pendingRequestId ||
        turn.thread?.dialogueRef || turn.thread?.sourceIssue || context.warning?.expiredLabel)
    const resumed = !context.history.length && !context.reply && !turn.pendingRequestId && turn.thread?.dialogueRef
    return (
        <>
            <CreateEntry
                navigation={<MobileNavigation />}
                conversationNotice={resumed ? resumedMessage : undefined}
                guidance={creationGuidance(creation)}
                apiControl={<ApiActionLauncher sources={sources.selectedIds.length ? sources.selected : sources.entries}
                    disabled={turn.processing} apply={onManualCreated} />}
                promptValue={prompt}
                inputRef={inputRef}
                selection={<>
                    {subject && !context.selected && (
                        <div className="flex items-center gap-2 py-1 text-label">
                            <span className="truncate">{limited ? "仅限此表" : "本轮关注"} · {subject === true ? "上次选择的表" : subject}</span>
                            {subject !== true && <Button type="button" variant="outline" size="xs" disabled={turn.processing}
                                aria-pressed={limited} onClick={() => { context.release(); setLimited(!limited); inputRef.current?.focus() }}>
                                {limited ? "解除限制" : "仅限此表"}
                            </Button>}
                            <Button type="button" variant="ghost" size="xs" disabled={turn.processing} onClick={() => {
                                setSubject(undefined)
                                context.clear()
                                inputRef.current?.focus()
                            }}>移除目标表</Button>
                        </div>
                    )}
                    <AssistantSelection context={context} disabled={turn.processing} />
                    <AssistantRecovery context={context} sourceIssue={turn.thread?.sourceIssue} failure={turn.diagnostic}
                        disabled={turn.processing} onSources={openSources}
                        retry={creation.consultation || sources.status || !aiModel.current || issue ? undefined : {
                            prompt,
                            fill(value) {
                                updatePrompt(value)
                                inputRef.current?.focus()
                            },
                            send: value => submitCreation(value, creation, props),
                        }} />
                    {creation.consultation && <p role="status" className="text-label text-muted-foreground">
                        当前仅可对话，重新选择可用范围后才能查询或创建工作台。
                    </p>}
                </>}
                onPromptChange={value => {
                    context.edited()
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
                        recovery={turn.action ?? context.reply?.feedback?.action}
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
                retry={!!prompt.trim() && !!turn.diagnostic?.retryable}
                onCancel={turn.cancel}
                onStartOver={() => {
                    context.startOver(subject === true)
                    if (!limited || subject === true) setSubject(undefined)
                    setFeedback(null)
                    inputRef.current?.focus()
                }}
                conversation={chatting && <SqlHost value={{ ...sqlTargets(sources.entries, sources.selectedIds),
                    disabled: turn.processing, apply: onManualCreated }}>
                    <CreationThread context={context} pendingId={turn.pendingRequestId} prompt={prompt}
                        hasTableTarget={limited && !!subject} onSelect={() => inputRef.current?.focus()}
                        onRevise={() => {
                            turn.cancel()
                            requestAnimationFrame(() => inputRef.current?.focus())
                        }}
                        onFill={(label, fromReference) => {
                            updatePrompt(fromReference ? "" : label)
                            inputRef.current?.focus()
                        }} />
                </SqlHost>}
                contextNote="AI 接收需求和授权结构，不接收查询记录。"
            />
            <SourceSetup creation={creation} onConfirm={confirmSources} onDirtyChange={onDirtyChange} onPendingChange={onPendingChange} />
        </>
    )
}
