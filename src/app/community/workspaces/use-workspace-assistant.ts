import { reviewAssistantEdit } from "./assistant-edit-application"
import { workspaceSourceIds } from "@shared/workspace-sources"
import { requiresDraftReview } from "@shared/schemas/task-progress"
import { useTransformProposal } from "./runtime/transforms/use-proposal"
import { refocusSubview } from "@shared/recent-edits"
import { useQueryClient } from "@tanstack/react-query"
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react"
import { onSourceScopeReset } from "../queries"
import type { HistoryAction } from "@shared/schemas/workspace-requests"
import type { OnEditSaved } from "./use-workspace-draft"
import { createStore } from "zustand/vanilla"
import { tableReselection, type EditorDialogue, type WorkspaceInputs } from "./workspace-inputs"
import { MAX_ASSISTANT_DATASOURCES, type AssistantBlock, type AssistantTurn } from "@shared/schemas/assistant-turn"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import type { AiMessage } from "./ai-sidebar"
import { editorHistory, privateExchange, restoredHistory, resumedMessage, type CreationAnswer } from "./creation-history"
import type { EditReview } from "./review-workspace-edit"
import { expiredComponent } from "./assistant-controls"
import { useAssistantContext } from "./use-assistant-context"
import { sameSourceSelection, useAssistantTurn, type AssistantReply } from "./use-assistant-turn"

const initialMessages: AiMessage[] = [
    { role: "assistant", text: "可以查看表结构、查询记录或提出修改。首次保存前请确认修改，已保存工作台的普通修改会自动保存。" },
]

type DraftBlock = Extract<AssistantBlock, { kind: "draft" }>

function liveFeedback(candidate: DraftBlock, previous: WorkspaceDocument | null) {
    if (!previous) return "查询已打开。继续修改后可保存为工作台。"
    if (candidate.mode === "create") return "已单独打开查询，原工作台保持不变。"
    const additions = candidate.document.components.filter((item) => !previous.components.some(({ id }) => id === item.id))
    return additions.length ? `已添加「${additions.map((item) => item.title).join("、")}」。` : "查询已更新。"
}

function replyMessages(reply: AssistantReply, previous: WorkspaceDocument | null, target?: string, privateEdit = false): AiMessage[] {
    const text = target ? `「${target}」 ${reply.instruction}` : reply.instruction
    const blocks = reply.blocks.filter((block) => block.kind !== "draft")
    const candidate = reply.blocks.find((block) => block.kind === "draft")
    const transient = privateEdit || privateExchange(reply)
    const messages: AiMessage[] = [{ role: "user", text, transient, run: { requestId: reply.requestId, traceId: reply.traceId, activity: reply.activity } }]
    if (blocks.length || reply.feedback?.notices.length || reply.feedback?.partial ||
        reply.feedback?.taskProgress && requiresDraftReview(reply.feedback.taskProgress)) {
        messages.push({ role: "assistant", reply: { ...reply, blocks } })
    }
    if (candidate?.presentation === "live") messages.push({ role: "assistant", text: liveFeedback(candidate, previous) })
    else if (candidate?.mode === "create") messages.push(previous
        ? { role: "assistant", text: "已打开独立预览，原工作台保持不变。" }
        : { role: "assistant", text: "已生成工作台草稿。", initialPreview: true })
    return messages
}

function boundSources(document: WorkspaceDocument | null) {
    return document ? workspaceSourceIds(document) : []
}

type AssistantOptions = {
    inputs: WorkspaceInputs
    entryKey: string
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
    saveError?: string | null
    editBlocked?: string
    onApply: (document: WorkspaceDocument, onSaved: OnEditSaved, taskReceipt?: string) => boolean
    onExpand: () => void
    onChooseSources: () => void
}

function useInstructions(inputs: WorkspaceInputs, workspaceId?: string) {
    // Only the mounted composer subscribes to keystrokes. The editor can restore a failed
    // proposal or clear drafts without owning the text as React state.
    const [instructions] = useState(() => createStore<string>(() => inputs.getInstructions(workspaceId)))
    useEffect(() => {
        if (!workspaceId) return
        inputs.setInstructions(workspaceId, instructions.getState())
        return instructions.subscribe(values => inputs.setInstructions(workspaceId, values))
    }, [inputs, workspaceId, instructions])
    function setInstructions(next: string | ((previous: string) => string)) {
        instructions.setState(next, true)
    }
    return [instructions, setInstructions] as const
}

function editorScope(draft: WorkspaceDocument | null, targetId: string | null, selectedIds: string[], sourceNames: ReadonlyMap<string, string>) {
    const target = draft?.components.find((component) => component.id === targetId && component.type !== "placeholder")
    const required = target && target.type !== "placeholder"
        ? draft?.queries.filter(query => query.id === target.queryId).map(query => query.datasourceId) ?? []
        : boundSources(draft)
    const overLimit = selectedIds.length > MAX_ASSISTANT_DATASOURCES
    const tooManyRequired = overLimit && required.length > MAX_ASSISTANT_DATASOURCES
    const missingSelection = selectedIds.some((id) => !sourceNames.has(id))
    const missingBinding = required.some(id => !selectedIds.includes(id))
    const needsSources = !selectedIds.length || overLimit || missingSelection || (!!target && missingBinding)
    const standaloneOnly = !target && missingBinding && !needsSources
    const selectionHint = overLimit
        ? `每次 AI 修改最多选择 ${MAX_ASSISTANT_DATASOURCES} 个数据源，请减少选择。`
        : missingSelection ? "请重新核对 AI 数据源选择。"
        : target ? "请选择这个组件绑定的数据源。" : "请至少选择一个数据源。"
    return { tooManyRequired, needsSources, selectionHint, standaloneOnly }
}

function useEditorDialogue(options: AssistantOptions, entry: EditorDialogue & { explicit: boolean; messages: AiMessage[] }) {
    const { inputs, entryKey, workspaceId, choice, initialAnswer, modelScope } = options
    const { thread, history, messages, sourceIds, explicit, context, restriction } = entry
    const beganAsDraft = useRef(!workspaceId)
    useLayoutEffect(() => {
        const transcript = editorHistory(history, messages)
        if (workspaceId) {
            if (beganAsDraft.current) {
                inputs.endCreation(entryKey)
                beganAsDraft.current = false
            }
            // An unsent instruction can outlive the mounted editor. Preserve its explicit scope.
            const retain = thread || explicit || restriction || context?.warning || context?.selected || choice
            inputs.rememberEditor(workspaceId, entryKey, retain ? {
                thread, history: transcript, sourceIds, context, choice, restriction,
            } : undefined)
        } else if (beganAsDraft.current && (thread || initialAnswer)) {
            const subject = context?.selected?.limited ? context.selected.subject : undefined
            inputs.rememberCreation(entryKey, { prompt: "", sourceIds, choice, thread, subject, limited: !!subject,
                context: { scope: JSON.stringify(sourceIds), model: modelScope, history: transcript,
                    warning: restriction ? expiredComponent : subject ? undefined : tableReselection(context) } })
        }
    }, [inputs, entryKey, workspaceId, thread, history, messages, sourceIds, explicit, context, choice, initialAnswer, modelScope, restriction])
}

function useEditReview(turnScope: string, setMessages: React.Dispatch<React.SetStateAction<AiMessage[]>>,
    turn: ReturnType<typeof useAssistantTurn>) {
    const [pendingReview, setPendingReview] = useState<{ scope: string; review: EditReview } | null>(null)
    const review = pendingReview?.scope === turnScope ? pendingReview.review : null
    const activeReview = useRef<EditReview | null>(null)
    useLayoutEffect(() => {
        activeReview.current = review
        return () => { activeReview.current = null }
    }, [review])
    // A reviewed candidate closes over its original draft. Never apply it to a newer local edit or revision.
    if (pendingReview && !review) {
        setPendingReview(null)
        setMessages(current => [...current, { role: "assistant", text: "工作台或编辑范围已变化，未应用上次提案。请重新提交修改。" }])
    }
    function setReview(value: EditReview | null) {
        setPendingReview(value && { scope: turnScope, review: value })
    }
    return {
        review, setReview,
        dismissReview(accepted: boolean) {
            if (!review || activeReview.current !== review) return
            activeReview.current = null
            setReview(null)
            if (accepted) review.apply()
            else {
                turn.recordEvent("declined")
                setMessages(current => [...current, { role: "assistant", text: "已取消本次修改，草稿保持不变。" }])
            }
        },
    }
}

function useConversation(options: AssistantOptions) {
    const client = useQueryClient()
    const {
        inputs, workspaceId, revision, localRevision, modelScope,
        draft, sourceNames, initialSourceIds, savingOrRefreshing, editingLocked, editBlocked, onExpand,
    } = options
    const initialAnswer = options.initialAnswer?.reply
    const receiptOwner = useRef<string | undefined>(undefined)
    // A reopened workspace follows the current bindings. Never widen an explicit source selection.
    const [explicitIds, setSelectedIds] = useState(initialSourceIds)
    const selectedIds = explicitIds ?? boundSources(draft)
    const [targetId, setTargetId] = useState<string | null>(options.resumed?.restriction ?? null)
    const [limited, setLimited] = useState(!!options.resumed?.restriction)
    const [scopeNotice, setScopeNotice] = useState<string>()
    const [priorRevision, setPriorRevision] = useState<number>()
    const restriction = limited ? targetId : null
    const [instructions, setInstructions] = useInstructions(inputs, workspaceId)
    const instructionRef = useRef<HTMLTextAreaElement>(null)
    const columnPrompt = useRef<string | undefined>(undefined)
    const [history, setHistory] = useState(() => options.initialAnswer?.history ?? options.resumed?.history ?? [])
    const [messages, setMessages] = useState<AiMessage[]>(() => initialAnswer ? replyMessages(initialAnswer, null) :
        history.length ? [] : options.resumed?.thread?.dialogueRef ?
            [{ role: "assistant", text: resumedMessage }] : initialMessages)
    const [separate, setSeparate] = useState<(Pick<DraftBlock, "document"> & Pick<AssistantReply, "feedback">) | null>(null)
    const [resume, setResume] = useState<{ ref: NonNullable<AssistantTurn["resumeTask"]>; scope: string; submitted?: boolean }>()
    const [ruleProposals, setRuleProposals] = useState<import("@shared/schemas/workspace-memory").RuleProposal[]>()
    useEffect(() => instructions.subscribe(value => {
        if (!value.trim()) setResume(current => current?.submitted ? current : undefined)
    }), [instructions])
    const turnScope = JSON.stringify([selectedIds, modelScope, restriction, workspaceId, revision, localRevision])
    const proposal = useTransformProposal(turnScope)
    const turn = useAssistantTurn(turnScope, initialAnswer ?? options.resumed?.thread)
    const { review, setReview, dismissReview } = useEditReview(turnScope, setMessages, turn)
    const [conflictRevision, setConflictRevision] = useState<number>()
    const revisionConflict = revision !== undefined && conflictRevision === revision
    const trackSaveFailure = useEffectEvent(() => turn.recordEvent("save_failed"))
    useEffect(() => {
        if (options.saveError) trackSaveFailure()
    }, [options.saveError])
    const scope = (id?: string, version?: number, local?: number) => JSON.stringify([selectedIds, restriction, id, version, local])
    const currentScope = scope(workspaceId, revision, options.dirty ? localRevision : undefined)
    const resumed = options.resumed?.context
    const followUp = initialAnswer?.blocks.filter(block => block.kind === "question" && !block.privateContext)
    const initial = initialAnswer ? {
        scope: currentScope, model: modelScope, selected: options.initialAnswer?.selected,
        reply: followUp?.length ? { ...initialAnswer, blocks: initialAnswer.blocks.filter(block => block.kind === "question" || block.kind === "text") } : undefined,
    } : resumed?.warning?.expiredLabel || resumed?.selected?.subject === true ? {
        scope: currentScope, model: modelScope, warning: resumed.warning, selected: resumed.selected,
    } : resumed
    const context = useAssistantContext(currentScope, modelScope, initial, "edit", () => {
        turn.newConversation()
        setResume(undefined)
        setRuleProposals(undefined)
        receiptOwner.current = undefined
        if (!restriction) setTargetId(null)
        setScopeNotice(undefined)
        setHistory([])
        setMessages(initialMessages)
        if (!workspaceId) inputs.rememberCreation(options.entryKey, { prompt: "", sourceIds: selectedIds, choice: options.choice })
        options.onForgetHistory?.()
    })
    useEditorDialogue(options, {
        sourceIds: selectedIds, explicit: !!explicitIds, context: context.resume, thread: turn.thread,
        history, messages, restriction: restriction ?? undefined,
    })
    const resetSource = useEffectEvent((id: string) => {
        if (!selectedIds.includes(id) && !turn.thread?.sourceIds.includes(id)) return
        setRuleProposals(undefined)
        setResume(undefined)
        turn.resetSource(selectedIds.includes(id))
        receiptOwner.current = undefined
        context.forgetSource()
        proposal.dismiss()
        setHistory([])
        setMessages(initialMessages)
        setReview(null)
        setSeparate(null)
        options.onForgetHistory?.()
    })
    useLayoutEffect(() => onSourceScopeReset((owner, id) => {
        if (owner === client) resetSource(id)
    }), [client])
    const busy = savingOrRefreshing || turn.processing || !!review || !!separate
    const resetGeneration = turn.reset
    const sourceScope = editorScope(draft, restriction, selectedIds, sourceNames)
    const target = draft?.components.find(item => item.id === targetId && item.type !== "placeholder")
    if (targetId && !target) {
        if (restriction) context.requireComponent()
        setTargetId(null)
        setLimited(false)
    }

    const consultation = !!turn.thread?.sourceIssue || !!editBlocked || editingLocked || revisionConflict || sourceScope.needsSources || !!context.warning?.expiredLabel ||
        (!!targetId && !target) || !!(context.selected?.limited && (restriction || (context.selected.subject && selectedIds.length !== 1)))

    function selectTarget(id: string | null, field?: string) {
        if (busy || editingLocked || editBlocked || proposal.current) return
        const changed = id !== targetId
        const tableLimited = context.selected?.limited || context.warning?.expiredLabel && !context.warning.component
        if (id && (changed || field) && (tableLimited || changed && restriction)) {
            setScopeNotice("当前仍有限制。如需选择其他组件，请先解除限制或清除选择。")
        } else if (changed || field) {
            if (changed) {
                setTargetId(id)
                setLimited(!!id && !!context.warning?.component)
            }
            setScopeNotice(undefined)
            if (context.warning?.component) context.release()
            else context.clear()
            resetGeneration()
            if (field) {
                const current = instructions.getState()
                if (current && current !== columnPrompt.current) {
                    setScopeNotice(`已保留未发送的内容。请在输入框中说明「${field}」列的显示要求。`)
                } else {
                    columnPrompt.current = `请用显示脚本格式化「${field}」列，要求是`
                    setInstructions(columnPrompt.current)
                }
            }
        }
        onExpand()
        requestAnimationFrame(() => instructionRef.current?.focus())
    }

    return {
        resumeTask: resume?.scope === turnScope ? resume.ref : undefined,
        markSubmitted: () => setResume(current => current && { ...current, submitted: true }),
        continueTask(ref: NonNullable<AssistantTurn["resumeTask"]>) {
            context.startOver()
            setResume({ ref, scope: turnScope })
            setInstructions("继续完善所选制作任务，保留已有修改。")
            requestAnimationFrame(() => instructionRef.current?.focus())
        },
        ruleProposals, setRuleProposals,
        instructions, setInstructions, instructionRef, messages, setMessages, history, setHistory, selectedIds, setSelectedIds,
        consultation, revisionConflict, setConflictRevision,
        scopeNotice, setScopeNotice, setPriorRevision, staleReceipt: priorRevision !== undefined && priorRevision === revision,
        freezeMessages() { setHistory(editorHistory(history, messages)); setMessages([]) },
        targetId, target, restriction, setTargetId, selectTarget, setLimited, busy, turn, proposal, scope, context, client, receiptOwner,
        separate, setSeparate, review, setReview, dismissReview, ...sourceScope,
    }
}

type Conversation = ReturnType<typeof useConversation>

function submitTurn(options: AssistantOptions, conversation: Conversation, instruction: string, clearSubmitted: () => void) {
    const { draft, workspaceId, revision, localRevision, aiModel, onApply, sourceNames } = options
    const {
        proposal, busy, context, targetId, target, consultation, selectedIds, turn, scope,
        setMessages, setInstructions, setSeparate, setReview,
    } = conversation
    const text = instruction.trim()
    if (proposal.current || !draft || !aiModel || !text || busy) return
    const { restriction } = conversation
    const table = context.selected?.limited ? context.selected : undefined
    const editor = { document: draft, localRevision, targetComponentId: restriction ?? undefined }
    const focus = !conversation.standaloneOnly && !restriction && !table && targetId
        ? { ...context.focus, componentId: targetId } : context.focus
    conversation.setPriorRevision(revision)
    conversation.setScopeNotice(undefined)
    const input: Pick<AssistantTurn, "datasourceIds" | "consultation" | "tableTarget" | "resumeTable" | "focus" | "continuation" | "editor"> = consultation ? {
        consultation: true,
        datasourceIds: selectedIds.length > MAX_ASSISTANT_DATASOURCES ? [] : selectedIds.filter(id => sourceNames.has(id)),
    } : {
        tableTarget: typeof table?.subject === "string" ? table.focus : undefined,
        resumeTable: table?.subject === true ? true : undefined,
        focus: restriction ? undefined : focus,
        continuation: restriction && (context.next?.objectRef || context.next?.pageRef) ? undefined : context.next,
        datasourceIds: selectedIds,
        editor: workspaceId && revision !== undefined ? { ...editor, kind: "saved", workspaceId, revision,
            recent: !conversation.standaloneOnly && !restriction && !table ? context.recent : undefined } : { ...editor, kind: "newDraft" },
    }
    const resumeTask = !consultation && !restriction && !table && !input.continuation?.objectRef && !input.continuation?.pageRef ? conversation.resumeTask : undefined
    if (resumeTask) conversation.markSubmitted()
    void turn.submit({ ...input, resumeTask, instruction: text, surface: "edit", aiModel }, (reply, script) => {
        conversation.setRuleProposals(reply.feedback?.ruleProposals)
        if (reply.transcript) {
            conversation.setHistory(restoredHistory(editorHistory(conversation.history, conversation.messages), reply.transcript))
            setMessages([])
        }
        conversation.receiptOwner.current = reply.requestId
        if (!restriction && !consultation && !reply.blocks.some(b => b.kind === "question" && b.privateContext)) conversation.setTargetId(null)
        if (script) {
            context.clear()
            setMessages((current) => [...current, ...replyMessages(reply, draft, target?.title)])
            clearSubmitted()
            void proposal.offer(script, cause => {
                setInstructions(previous => previous || instruction)
                setMessages((current) => [...current, { role: "assistant",
                    text: "系统诊断 · " + cause + "脚本自动修复未完成，提案已取消。原配置未改变，可重新发送需求。" }])
            })
            return
        }
        const candidate = reply.blocks.find((block) => block.kind === "draft")
        const answer = { ...reply, blocks: reply.blocks.filter((block) => block.kind !== "draft") }
        const editing = candidate?.mode === "edit"
        // Never present optimistic completion prose before review and the save receipt.
        const { feedback } = answer
        const visible = editing ? { ...answer, blocks: [], feedback: feedback && { ...feedback, taskProgress: undefined } } : reply
        setMessages((current) => [...current, ...replyMessages(visible, draft, target?.title,
            privateExchange(answer))])
        if (!candidate) {
            const only = reply.blocks.length === 1 && reply.blocks[0]
            const recent = only && only.kind === "text" && only.subviewOwnerId && workspaceId && revision !== undefined &&
                !restriction && refocusSubview({ id: workspaceId, revision, document: draft }, only.subviewOwnerId, context.recent)
            if (recent) context.committed(scope(workspaceId, revision), recent)
            else context.remember(answer)
            return clearSubmitted()
        }
        if (candidate.mode === "create") {
            context.remember(answer)
            setSeparate({ document: candidate.document, feedback })
            if (candidate.presentation === "live") clearSubmitted()
            return
        }
        // A new proposal supersedes the prior question even if the user declines to save it.
        context.clear()
        reviewAssistantEdit({
            candidate, answer: { ...answer, feedback: feedback?.taskProgress ? { ...feedback, notices: [], partial: undefined } : undefined },
            reviewRequired: !workspaceId || !!feedback?.reviewEdit || !!(feedback?.taskProgress && requiresDraftReview(feedback.taskProgress)),
            context, draft, scope,
            target: restriction ? target : undefined, sourceNames, clearSubmitted, setMessages, setReview,
            onApply: (document, remember) => onApply(document, saved => {
                if (conversation.receiptOwner.current !== reply.requestId) return
                conversation.receiptOwner.current = undefined
                remember(saved)
            }, feedback?.taskReceipt),
        })
    }, code => {
        if (code === "workspace_revision_conflict") conversation.setConflictRevision(revision)
        else context.invalidate()
    }, exchange => {
        setMessages(current => [...current, { role: "user", text: "", run: { requestId: exchange.id, traceId: exchange.traceId, activity: exchange.activity } },
            { role: "assistant", text: exchange.answer }])
    }, conversation.standaloneOnly)
}

function instructionForm(options: AssistantOptions, conversation: Conversation) {
    const { editBlocked, aiModel, editingLocked, savingOrRefreshing, onChooseSources } = options
    const {
        tooManyRequired, turn, proposal, context, instructions, setInstructions, target, consultation,
        messages, instructionRef, selectTarget, selectedIds, review, needsSources, selectionHint,
    } = conversation
    const blocked = editBlocked ?? (tooManyRequired
        ? `工作台绑定的数据源超过 ${MAX_ASSISTANT_DATASOURCES} 个，暂不支持用 AI 整体修改。可减少选择后独立查询，或仅限一个组件。`
        : undefined)
    const modelIssue = !aiModel ? options.modelIssue ?? "请选择可用的生成模型。" : undefined
    return {
        script: proposal.current && { checking: proposal.current.checking, dismiss() {
            proposal.dismiss()
            turn.recordEvent("declined")
            conversation.setMessages(current => [...current, { role: "assistant", text: "已取消脚本提案，原配置未改变。" }])
        } },
        context,
        instructions,
        updateInstruction: (value: string) => setInstructions(value),
        messages,
        // Save status belongs to this editor, never to the stored conversation text.
        initialPreviewStatus: options.workspaceId ? "已生成草稿并保存为工作台。"
            : options.saveError || savingOrRefreshing ? undefined : "已生成工作台草稿，尚未保存。",
        hasThread: !!turn.thread,
        dialogueRef: turn.thread?.dialogueRef,
        creationHistory: conversation.history,
        instructionRef,
        targetTitle: target?.title,
        scopeNotice: conversation.scopeNotice && (conversation.restriction || context.selected?.limited || context.warning || target) ? conversation.scopeNotice : undefined,
        limited: !!conversation.restriction,
        standaloneOnly: conversation.standaloneOnly && !consultation,
        consultation,
        scopeLocked: !!editBlocked || editingLocked || savingOrRefreshing || !!review || !!proposal.current,
        onRestrictTarget() {
            if (context.selected?.limited || context.warning?.expiredLabel) {
                conversation.setScopeNotice("请先解除限制或清除选择，再限定组件。")
                return
            }
            conversation.setLimited(!conversation.restriction)
            conversation.setScopeNotice(undefined)
            context.clear()
            turn.reset()
        },
        onClearTarget: () => selectTarget(null),
        sourceCount: selectedIds.length,
        sourceIssue: turn.thread?.sourceIssue,
        pending: turn.processing,
        pendingRequestId: turn.pendingRequestId,
        onCancel: turn.cancel,
        disabled: savingOrRefreshing || !!review || !!proposal.current,
        error: turn.error ?? blocked ?? modelIssue ?? (conversation.revisionConflict ? "工作台有更新。读取当前版本后才能修改。" : needsSources ? selectionHint : null),
        diagnostic: turn.diagnostic,
        onEditAfterError: turn.error ? turn.reset : undefined,
        onChooseSources,
        onSubmit: (instruction: string, clear: () => void) => submitTurn(options, conversation, instruction, clear),
    }
}

export function useWorkspaceAssistant(options: AssistantOptions) {
    const conversation = useConversation(options)
    const {
        busy, proposal, context, setMessages, turn, review, separate, setSeparate, selectedIds,
        setSelectedIds, targetId, setTargetId, selectTarget, setInstructions,
    } = conversation
    const { editBlocked, editingLocked } = options
    const resetGeneration = turn.reset
    return {
        busy,
        proposal,
        revisionConflict: conversation.revisionConflict,
        scriptFinished(applied: boolean) {
            proposal.dismiss()
            if (!applied) turn.recordEvent("declined")
            context.clear()
            setMessages((current) => [...current, { role: "assistant",
                text: applied ? "已启用并保存显示脚本。" : "已取消脚本提案，原配置未改变。" }])
        },
        recovery: turn.action ?? context.reply?.feedback?.action,
        turnFailed: !!turn.error || conversation.staleReceipt,
        review,
        separate,
        dismissSeparate(saved: boolean) {
            if (!saved) turn.recordEvent("discarded")
            else setMessages(current => [...current, { role: "assistant", text: "已另存为新工作台。" }])
            setSeparate(null)
        },
        dismissReview: conversation.dismissReview,
        selectedIds,
        onConfirmSources(ids: string[]) {
            const unchanged = sameSourceSelection(selectedIds, ids)
            if (!unchanged || turn.thread?.sourceIssue) turn.confirmSources()
            if (unchanged) {
                setSelectedIds(selectedIds)
                return
            }
            conversation.freezeMessages()
            context.changeSources(ids)
            setSelectedIds(ids)
            resetGeneration()
        },
        editTarget: { targetId, disabled: !!editBlocked || busy || editingLocked || !!proposal.current, select: selectTarget },
        ruleProposals: conversation.ruleProposals,
        setRuleProposals: conversation.setRuleProposals,
        continueTask: conversation.restriction || conversation.consultation || conversation.standaloneOnly || conversation.context.selected?.limited || options.dirty
            ? undefined : conversation.continueTask,
        sidebar: instructionForm(options, conversation),
        documentEdited() {
            turn.cancel()
            turn.recordEvent("manual_edit")
            context.clear()
        },
        historyApplied(_document: WorkspaceDocument, direction?: HistoryAction) {
            turn.cancel()
            turn.recordEvent(direction ?? "refresh")
            conversation.setConflictRevision(undefined)
            context.clear()
            const text = direction ? {
                undo: "已撤销上一步修改。", redo: "已重做上一步修改。", restore: "已恢复所选版本，可以继续调整。",
            }[direction] : "已读取最新工作台。"
            setMessages((current) => [...current, { role: "assistant", text }])
        },
        restore() {
            turn.cancel()
            turn.recordEvent("discarded")
            if (!conversation.restriction) setTargetId(null)
            setInstructions("")
            if (!context.selected?.limited && !conversation.restriction) setSelectedIds(undefined)
            context.clear()
            setMessages(current => [...current, { role: "assistant", text: "已放弃草稿，继续使用已保存的工作台。" }])
        },
    }
}
