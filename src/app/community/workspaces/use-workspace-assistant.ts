import { reviewAssistantEdit } from "./assistant-edit-application"
import { workspaceSourceIds } from "@shared/workspace-sources"
import { useTransformProposal } from "./runtime/transforms/use-proposal"
import { refocusSubview } from "@shared/recent-edits"
import { useQueryClient } from "@tanstack/react-query"
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react"
import { onSourceScopeReset } from "../queries"
import type { HistoryAction } from "@shared/schemas/workspace-requests"
import type { OnEditSaved } from "./use-workspace-draft"
import { createStore } from "zustand/vanilla"
import { tableReselection, type EditorDialogue, type Instructions, type WorkspaceInputs } from "./workspace-inputs"
import { MAX_ASSISTANT_DATASOURCES, type AssistantBlock, type AssistantTurn } from "@shared/schemas/assistant-turn"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import type { AiMessage } from "./ai-sidebar"
import { editorHistory, privateExchange, type CreationAnswer } from "./creation-history"
import { displayEdit } from "./display-feedback"
import { styleChanges } from "./table-edit-review"
import type { EditReview } from "./review-workspace-edit"
import { useAssistantContext } from "./use-assistant-context"
import { activeContinuation, sameSourceSelection, useAssistantTurn, type AssistantReply } from "./use-assistant-turn"

const initialMessages: AiMessage[] = [
    { role: "assistant", text: "可以查看表结构、查询记录或提出修改。修改会自动保存，可以连续调整。" },
]

function updateInstruction(previous: ReadonlyMap<string | null, string>, targetId: string | null, value: string) {
    const next = new Map(previous)
    if (value) next.set(targetId, value)
    else next.delete(targetId)
    return next
}

type DraftBlock = Extract<AssistantBlock, { kind: "draft" }>

function liveFeedback(candidate: DraftBlock, previous: WorkspaceDocument | null) {
    if (!previous) return "查询已打开。继续修改时会自动保存为工作台。"
    if (candidate.mode === "create") return "已单独打开查询，原工作台保持不变。"
    const additions = candidate.document.components.filter((item) => !previous.components.some(({ id }) => id === item.id))
    return additions.length ? `已添加「${additions.map((item) => item.title).join("、")}」。` : "查询已更新。"
}

function replyMessages(reply: AssistantReply, previous: WorkspaceDocument | null, target?: string, privateEdit = false): AiMessage[] {
    const text = target ? `「${target}」 ${reply.instruction}` : reply.instruction
    const blocks = reply.blocks.filter((block) => block.kind !== "draft")
    const candidate = reply.blocks.find((block) => block.kind === "draft")
    const transient = privateEdit || privateExchange({ ...reply, blocks }) || candidate?.document.queries.some(q => q.sql)
    const messages: AiMessage[] = [{ role: "user", text, transient, run: { requestId: reply.requestId, traceId: reply.traceId } }]
    if (blocks.length) messages.push({ role: "assistant", reply: { ...reply, blocks } })
    else if (candidate?.presentation === "live") messages.push({ role: "assistant", text: liveFeedback(candidate, previous) })
    return messages
}

function boundSources(document: WorkspaceDocument | null) {
    return document ? workspaceSourceIds(document) : []
}

type AssistantOptions = {
    inputs: WorkspaceInputs
    workspaceId?: string
    draft: WorkspaceDocument | null
    sourceNames: ReadonlyMap<string, string>
    initialSourceIds?: string[]
    aiModel?: AssistantTurn["aiModel"]
    modelScope: string
    modelIssue?: string
    revision?: number
    dirty: boolean
    localRevision: number
    initialAnswer?: CreationAnswer
    resumed?: EditorDialogue
    choice?: EditorDialogue["choice"]
    onForgetHistory?: () => void
    savingOrRefreshing: boolean
    editingLocked: boolean
    editBlocked?: string
    onApply: (document: WorkspaceDocument, onSaved: OnEditSaved) => boolean
    onExpand: () => void
    onChooseSources: () => void
}

function useInstructions(inputs: WorkspaceInputs, workspaceId?: string) {
    // Only the mounted composer subscribes to keystrokes. The editor can restore a failed
    // proposal or clear drafts without owning the text as React state.
    const [instructions] = useState(() => createStore<Instructions>(() => inputs.getInstructions(workspaceId)))
    useEffect(() => {
        if (!workspaceId) return
        inputs.setInstructions(workspaceId, instructions.getState())
        return instructions.subscribe(values => inputs.setInstructions(workspaceId, values))
    }, [inputs, workspaceId, instructions])
    function setInstructions(next: Instructions | ((previous: Instructions) => Instructions)) {
        instructions.setState(next, true)
    }
    return [instructions, setInstructions] as const
}

function editorScope(draft: WorkspaceDocument | null, targetId: string | null, selectedIds: string[], sourceNames: ReadonlyMap<string, string>) {
    const target = draft?.components.find((component) => component.id === targetId && component.type !== "placeholder")
    const required = target && target.type !== "placeholder"
        ? draft?.queries.filter(query => query.id === target.queryId).map(query => query.datasourceId) ?? []
        : boundSources(draft)
    const tooManyRequired = required.length > MAX_ASSISTANT_DATASOURCES
    const overLimit = selectedIds.length > MAX_ASSISTANT_DATASOURCES
    const missingSelection = selectedIds.some((id) => !sourceNames.has(id))
    const needsSources = !selectedIds.length || overLimit || missingSelection || required.some(id => !selectedIds.includes(id))
    const selectionHint = overLimit
        ? `每次 AI 修改最多选择 ${MAX_ASSISTANT_DATASOURCES} 个数据源，请减少选择。`
        : missingSelection ? "请重新核对 AI 数据源选择。"
        : target ? "请选择这个组件绑定的数据源。" : "请选择当前工作台使用的全部数据源。"
    return { target, tooManyRequired, needsSources, selectionHint }
}

function useConversation(options: AssistantOptions) {
    const client = useQueryClient()
    const {
        inputs, workspaceId, revision, localRevision, modelScope,
        draft, sourceNames, initialSourceIds, savingOrRefreshing, editingLocked, editBlocked, onExpand,
    } = options
    const initialAnswer = options.initialAnswer?.reply
    // A reopened workspace follows the current bindings. Never widen an explicit source selection.
    const [explicitIds, setSelectedIds] = useState(initialSourceIds)
    const selectedIds = explicitIds ?? boundSources(draft)
    const [targetId, setTargetId] = useState<string | null>(null)
    const [instructions, setInstructions] = useInstructions(inputs, workspaceId)
    const instructionRef = useRef<HTMLTextAreaElement>(null)
    const [history, setHistory] = useState(() => options.initialAnswer?.history ?? options.resumed?.history ?? [])
    const [messages, setMessages] = useState<AiMessage[]>(() => initialAnswer ? replyMessages(initialAnswer, null) :
        history.length ? [] : options.resumed?.thread.dialogueRef ?
            [{ role: "assistant", text: "可以继续本页对话。发送时会重新核对数据源权限。" }] : initialMessages)
    const [separate, setSeparate] = useState<DraftBlock | null>(null)
    const [liveDraft, setLiveDraft] = useState(() => initialAnswer?.blocks.some(
        (block) => block.kind === "draft" && block.presentation === "live",
    ) ?? false)
    const [review, setReview] = useState<EditReview | null>(null)
    const turnScope = JSON.stringify([selectedIds, modelScope, targetId, workspaceId, revision, localRevision])
    const proposal = useTransformProposal(turnScope)
    const turn = useAssistantTurn(turnScope, initialAnswer ?? options.resumed?.thread)
    const scope = (id?: string, version?: number, local?: number) => JSON.stringify([selectedIds, targetId, id, version, local])
    const currentScope = scope(workspaceId, revision, options.dirty ? localRevision : undefined)
    const previousInstruction = options.initialAnswer?.previousInstruction
    const resumed = options.resumed?.context
    const initial = resumed?.warning?.expiredLabel ? {
        scope: currentScope, model: modelScope, goal: "", awaitingAnswer: false, warning: resumed.warning,
    } : resumed ?? (previousInstruction ? {
        scope: currentScope, model: modelScope, goal: "", awaitingAnswer: false, previousInstruction,
    } : undefined)
    const context = useAssistantContext(currentScope, modelScope, initial, "edit", () => {
        turn.newConversation()
        setHistory([])
        setMessages(initialMessages)
        if (!workspaceId) inputs.rememberCreation({ prompt: "", sourceIds: selectedIds, choice: options.choice })
        options.onForgetHistory?.()
    })
    const thread = turn.thread
    const resume = context.resume
    const choice = options.choice
    const beganAsDraft = useRef(!workspaceId)
    useLayoutEffect(() => {
        const transcript = editorHistory(history, messages)
        if (workspaceId) {
            if (beganAsDraft.current) {
                inputs.rememberCreation({ prompt: "", sourceIds: [] })
                beganAsDraft.current = false
            }
            inputs.rememberEditor(workspaceId, thread && { thread, history: transcript, sourceIds: selectedIds, context: resume, choice })
        } else if (beganAsDraft.current && (thread || initialAnswer)) {
            const scope = JSON.stringify(selectedIds)
            inputs.rememberCreation({ prompt: "", sourceIds: selectedIds, choice, thread,
                context: { scope, model: modelScope, history: transcript, goal: "", awaitingAnswer: false,
                    warning: tableReselection(resume) } })
        }
    }, [inputs, workspaceId, thread, history, messages, selectedIds, resume, choice, initialAnswer, modelScope])
    const resetSource = useEffectEvent((id: string, reason: "source" | "rule") => {
        if (!selectedIds.includes(id) && !turn.thread?.sourceIds.includes(id)) return
        turn.resetSource(reason)
        context.forgetSource()
        proposal.dismiss()
        setHistory(reason === "rule" ? editorHistory(history, messages) : [])
        setMessages(reason === "rule" ? [] : initialMessages)
        setReview(null)
        setSeparate(null)
        if (reason !== "rule") options.onForgetHistory?.()
    })
    useLayoutEffect(() => onSourceScopeReset((owner, id, reason) => {
        if (owner === client) resetSource(id, reason)
    }), [client])
    const busy = savingOrRefreshing || turn.processing || !!review || !!separate
    const resetGeneration = turn.reset
    const { target, tooManyRequired, needsSources, selectionHint } = editorScope(draft, targetId, selectedIds, sourceNames)
    if (targetId && !target) setTargetId(null)

    function selectTarget(id: string | null) {
        if (busy || editingLocked || editBlocked || proposal.current) return
        if (id !== targetId) {
            setTargetId(id)
            context.clear()
            resetGeneration()
        }
        onExpand()
        requestAnimationFrame(() => instructionRef.current?.focus())
    }

    return {
        instructions, setInstructions, instructionRef, messages, setMessages, history, selectedIds, setSelectedIds,
        freezeMessages() { setHistory(editorHistory(history, messages)); setMessages([]) },
        targetId, target, setTargetId, selectTarget, busy, turn, proposal, scope, context, client,
        separate, setSeparate, liveDraft, setLiveDraft, review, setReview, tooManyRequired, needsSources, selectionHint,
    }
}

type Conversation = ReturnType<typeof useConversation>

function submitTurn(options: AssistantOptions, conversation: Conversation, instruction: string, clearSubmitted: () => void) {
    const { draft, workspaceId, revision, localRevision, aiModel, editBlocked, editingLocked, onChooseSources, onApply, sourceNames } = options
    const {
        proposal, tooManyRequired, busy, context, targetId, target, needsSources, selectedIds, turn, scope,
        setMessages, setInstructions, setLiveDraft, setSeparate, setReview, client,
    } = conversation
    const text = instruction.trim()
    if (proposal.current || !draft || !aiModel || editBlocked || tooManyRequired || !text || busy || editingLocked || context.warning?.expiredLabel || (targetId && !target)) return
    if (needsSources) {
        onChooseSources()
        return
    }
    const editor = { document: draft, localRevision, targetComponentId: target?.id }
    void turn.submit({
        surface: "edit",
        instruction: text,
        continuation: target && (context.next?.objectRef || context.next?.pageRef) ? undefined : activeContinuation(context.next, context.reply),
        datasourceIds: selectedIds,
        aiModel,
        editor: workspaceId && revision !== undefined ? { ...editor, kind: "saved", workspaceId, revision, recent: !target && !context.next?.objectRef ? context.recent : undefined } : { ...editor, kind: "newDraft" },
    }, (reply, script) => {
        if (script) {
            context.clear()
            setMessages((current) => [...current, ...replyMessages(reply, draft, target?.title)])
            clearSubmitted()
            setLiveDraft(true)
            void proposal.offer(script, () => {
                setInstructions((previous) => previous.has(targetId) ? previous : updateInstruction(previous, targetId, instruction))
                setMessages((current) => [...current, { role: "assistant",
                    text: "脚本自动修复未完成，提案已取消。原配置未改变，可重新发送需求。" }])
            })
            return
        }
        const candidate = reply.blocks.find((block) => block.kind === "draft")
        const answer = { ...reply, blocks: reply.blocks.filter((block) => block.kind !== "draft") }
        const editing = candidate?.mode === "edit"
        const display = editing ? displayEdit(draft, candidate.document) : undefined
        const styles = editing ? styleChanges(draft, candidate.document) : []
        const presentationEdit = !!display || styles.length > 0
        // Never present optimistic completion prose before review and the save receipt.
        const visible = editing ? { ...answer, blocks: [] } : reply
        setMessages((current) => [...current, ...replyMessages(visible, draft, target?.title,
            presentationEdit || privateExchange(answer) || !!candidate?.document.queries.some(q => q.sql))])
        if (!candidate) {
            const only = reply.blocks.length === 1 && reply.blocks[0]
            const recent = only && only.kind === "text" && only.subviewOwnerId && workspaceId && revision !== undefined &&
                !target && refocusSubview({ id: workspaceId, revision, document: draft }, only.subviewOwnerId, context.recent)
            if (recent) context.committed(scope(workspaceId, revision), text, recent)
            else context.remember(answer)
            return clearSubmitted()
        }
        if (candidate.mode === "create") {
            context.remember(answer)
            setSeparate(candidate)
            if (candidate.presentation === "live") clearSubmitted()
            return
        }
        reviewAssistantEdit({
            candidate, answer, display, styles, text, context, draft, revision, workspaceId, client, scope,
            target, targetId, sourceNames, onApply, clearSubmitted, setMessages, setLiveDraft, setReview,
        })
    }, context.invalidate)
}

function instructionForm(options: AssistantOptions, conversation: Conversation) {
    const { editBlocked, aiModel, editingLocked, savingOrRefreshing, onChooseSources } = options
    const {
        tooManyRequired, turn, proposal, context, instructions, setInstructions, targetId, target,
        messages, instructionRef, selectTarget, selectedIds, review, needsSources, selectionHint,
    } = conversation
    const blocked = editBlocked ?? (tooManyRequired
        ? `工作台绑定的数据源超过 ${MAX_ASSISTANT_DATASOURCES} 个，暂不支持用 AI 整体修改。`
        : undefined)
    const modelIssue = !aiModel ? options.modelIssue ?? "请选择可用的生成模型。" : undefined
    return {
        script: proposal.current && { checking: proposal.current.checking, dismiss: proposal.dismiss },
        context,
        instructions, targetId,
        updateInstruction: (value: string) => setInstructions((previous) => updateInstruction(previous, targetId, value)),
        messages,
        hasThread: !!turn.thread,
        creationHistory: conversation.history,
        instructionRef,
        targetTitle: target?.title,
        onClearTarget: () => selectTarget(null),
        sourceCount: selectedIds.length,
        pending: turn.processing,
        pendingRequestId: turn.pendingRequestId,
        onCancel: turn.cancel,
        disabled: !!blocked || editingLocked || savingOrRefreshing || !!review || !!proposal.current,
        error: blocked ?? turn.error ?? modelIssue ?? (needsSources ? selectionHint : null),
        diagnostic: blocked ? undefined : turn.diagnostic,
        onEditAfterError: turn.error ? turn.reset : undefined,
        onChooseSources,
        onSubmit: (instruction: string, clear: () => void) => submitTurn(options, conversation, instruction, clear),
    }
}

export function useWorkspaceAssistant(options: AssistantOptions) {
    const conversation = useConversation(options)
    const {
        busy, proposal, context, setMessages, liveDraft, turn, review, separate, setSeparate, setReview, selectedIds,
        setSelectedIds, targetId, setTargetId, selectTarget, setInstructions,
    } = conversation
    const { editBlocked, editingLocked } = options
    const resetGeneration = turn.reset
    return {
        busy,
        proposal,
        scriptFinished(applied: boolean) {
            proposal.dismiss()
            context.clear()
            setMessages((current) => [...current, { role: "assistant",
                text: applied ? "已启用并保存显示脚本。" : "已取消脚本提案，原配置未改变。" }])
        },
        liveDraft,
        recovery: turn.action,
        turnFailed: !!turn.error,
        review,
        separate,
        dismissSeparate: () => setSeparate(null),
        dismissReview(accepted: boolean) {
            setReview(null)
            if (!accepted) setMessages(current => [...current, { role: "assistant", text: "已取消本次修改，草稿保持不变。" }])
        },
        selectedIds,
        onConfirmSources(ids: string[]) {
            if (sameSourceSelection(selectedIds, ids)) {
                setSelectedIds(selectedIds)
                return
            }
            conversation.freezeMessages()
            context.clear()
            setSelectedIds(ids)
            resetGeneration()
        },
        editTarget: { targetId, disabled: !!editBlocked || busy || editingLocked || !!proposal.current, select: selectTarget },
        sidebar: instructionForm(options, conversation),
        documentEdited() {
            context.clear()
            resetGeneration()
        },
        historyApplied(document: WorkspaceDocument, direction?: HistoryAction) {
            if (!document.components.some((item) => item.id === targetId && item.type !== "placeholder")) setTargetId(null)
            context.clear()
            resetGeneration()
            const text = direction ? {
                undo: "已撤销上一步修改。", redo: "已重做上一步修改。", restore: "已恢复所选版本，可以继续调整。",
            }[direction] : "已读取最新工作台。"
            setMessages((current) => [...current, { role: "assistant", text }])
        },
        restore() {
            setTargetId(null)
            setInstructions(new Map())
            setSelectedIds(undefined)
            context.clear()
            setMessages(current => [...current, { role: "assistant", text: "已放弃草稿，继续使用已保存的工作台。" }])
        },
    }
}
