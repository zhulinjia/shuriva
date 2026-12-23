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
import { useAssistantContext } from "./use-assistant-context"
import { MobileNavigation } from "../layout/community-sidebar"
import { AssistantDiagnostic } from "./assistant-diagnostic"
import { AssistantSelection } from "./assistant-results"
import { CreationThread } from "./creation-thread"
import { privateExchange, taskHint, type CreationAnswer } from "./creation-history"
import type { AssistantBlock, AssistantTurn } from "@shared/schemas/assistant-turn"
import { AiModelSelect } from "../ai/ai-model-select"
import { useAiModelSelection } from "../ai/use-ai-model-selection"
import { useConfirmedTask, useSourceSelection, type SourceRequest } from "./use-creation-sources"
import type { WorkspaceInputs } from "./workspace-inputs"
import { activeContinuation, instructionLimitIssue, sameSourceSelection, useAssistantTurn } from "./use-assistant-turn"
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
    const [start] = useState(() => inputs.readCreation(location.state?.request))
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
    if (sources.changed && subject) setSubject(undefined)
    useLayoutEffect(() => {
        inputs.rememberCreation({ draftId, prompt: typed, sourceIds: sources.selectedIds, choice: aiModel.choice, context: context.resume, subject, thread: turn.thread })
    }, [inputs, draftId, typed, sources.selectedIds, aiModel.choice, context.resume, subject, turn.thread])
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
    const resetSource = useEffectEvent((id: string, reason: "source" | "rule") => {
        if (!sources.selectedIds.includes(id) && !turn.thread?.sourceIds.includes(id)) return
        turn.resetSource(reason)
        if (reason === "rule") context.clear()
        else context.forgetSource()
        setSubject(undefined)
        if (setup && typeof setup === "object") setSetup("picker")
    })
    useLayoutEffect(() => onSourceScopeReset((owner, id, reason) => {
        if (owner === client) resetSource(id, reason)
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

    return {
        sources, aiModel, modelRef, modelKey, turn, context, prompt, subject, setSubject, inputRef,
        updatePrompt, setup, setSetup, openSources, feedback, setFeedback, issue, turnError,
    }
}

type Creation = ReturnType<typeof useCreation>

function creationGuidance({ sources, aiModel, issue }: Creation) {
    if (sources.offline || aiModel.providers.fetchStatus === "paused") return "当前离线，仍可填写需求。恢复连接后请核对数据源和模型。"
    if (sources.changed) return "原选择已变化，请重新选择数据源。已填写的需求会保留。"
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
    const { turn, context, aiModel, subject, sources, modelRef, setFeedback, setSetup, openSources, issue, updatePrompt } = creation
    if (context.warning?.expiredLabel) return
    const instruction = prompt.trim()
    const limitIssue = instructionLimitIssue(instruction)
    setFeedback(null)
    if (!instruction) {
        setFeedback({ action: "prompt", message: "先描述你想完成的业务任务，再发送。" })
    } else if (limitIssue) {
        setFeedback({ action: "prompt", message: limitIssue })
    } else if (!sources.selectedIds.length) {
        setSetup({ instruction, modelKey: creation.modelKey })
    } else if (sources.status) {
        openSources()
    } else if (issue) {
        setFeedback("model")
        modelRef.current?.focus()
    } else if (!aiModel.current) {
        setSetup("model")
    } else {
        const model = aiModel.current.value
        const useTarget = !context.next?.pageRef && !context.next?.objectRef && sources.selectedIds[0]
        const input = {
            instruction,
            // Signed page references already bind the source and table selected in the structure browser.
            resumeTable: useTarget && subject === true ? true as const : undefined,
            tableTarget: useTarget && typeof subject === "string" ? { sourceId: useTarget, tableName: subject } : undefined,
            datasourceIds: sources.selectedIds, aiModel: model, continuation: activeContinuation(context.next, context.reply),
        }
        void turn.submit({ surface: "create", ...input }, (response) => {
            const draft = response.blocks.find((block) => block.kind === "draft")
            if (draft) {
                inputs.rememberCreation({ prompt: "", sourceIds: [] })
                // The new editor already knows the draft. Carry only the user's
                // current task. An SQL draft can echo a pasted statement or its literals.
                const scoped = subject || context.next?.objectRef || context.next?.pageRef
                const restricted = draft.document.queries.some(query => query.sql)
                    || (context.reply && privateExchange(context.reply))
                    || privateExchange({ ...response, blocks: response.blocks.filter(block => block !== draft) })
                const previousInstruction = scoped || restricted ? undefined : taskHint(context.next, instruction)
                onCreated(draft, { reply: response, history: context.history, previousInstruction }, sources.selectedIds, model)
            } else {
                context.remember(response)
                updatePrompt("")
            }
        }, () => {
            context.invalidate("", subject === true ? "上次选择的表" : subject)
            creation.setSubject(undefined)
        })
    }
}

function useSourceConfirmation(creation: Creation, props: Props) {
    const { sources, setup, setSubject, context, turn } = creation
    const confirm = useConfirmedTask(sources.selectedIds, task => {
        if (task.modelKey !== creation.modelKey || task.instruction !== creation.prompt.trim() || turn.processing) return
        submitCreation(task.instruction, creation, props)
    })

    return (ids: string[]) => {
        if (sameSourceSelection(sources.selectedIds, ids)) return
        if (setup && typeof setup === "object" && ids.length && !sources.selectedIds.length) {
            confirm(setup, ids)
        }
        context.changeSources(ids)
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
        sources, aiModel, modelRef, turn, context, prompt, subject, setSubject, inputRef,
        updatePrompt, setSetup, openSources, feedback, setFeedback, issue, turnError,
    } = creation
    const chatting = !!(context.reply || context.receipt || context.history.length || turn.pendingRequestId || turn.thread?.dialogueRef)
    const resumed = !context.history.length && !context.reply && !context.receipt && !turn.pendingRequestId && turn.thread?.dialogueRef
    return (
        <>
            <CreateEntry
                navigation={<MobileNavigation />}
                conversationNotice={resumed ? "可以继续本页对话。发送时会重新核对数据源权限。" : undefined}
                guidance={creationGuidance(creation)}
                apiControl={<ApiActionLauncher sources={sources.selectedIds.length ? sources.selected : sources.entries}
                    disabled={turn.processing} apply={onManualCreated} />}
                promptValue={prompt}
                inputRef={inputRef}
                selection={<>
                    {subject && !context.selected && (
                        <div className="flex items-center gap-2 py-1 text-label">
                            <span className="truncate">目标表 · {subject === true ? "上次选择的表" : subject}</span>
                            <Button type="button" variant="ghost" size="xs" disabled={turn.processing} onClick={() => {
                                setSubject(undefined)
                                context.clear()
                                inputRef.current?.focus()
                            }}>移除目标表</Button>
                        </div>
                    )}
                    <AssistantSelection context={context} disabled={turn.processing} conversation={chatting} />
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
                retry={!!turn.diagnostic?.retryable}
                submitDisabled={!!context.warning?.expiredLabel || (!!subject && sources.selectedIds.length !== 1)}
                onCancel={turn.cancel}
                onStartOver={() => {
                    context.startOver()
                    setSubject(undefined)
                    setFeedback(null)
                    inputRef.current?.focus()
                }}
                conversation={chatting && <SqlHost value={{ ...sqlTargets(sources.entries, sources.selectedIds),
                    disabled: turn.processing, apply: onManualCreated }}>
                    <CreationThread context={context} pendingId={turn.pendingRequestId} prompt={prompt}
                        hasTableTarget={!!subject} onSelect={() => inputRef.current?.focus()}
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
