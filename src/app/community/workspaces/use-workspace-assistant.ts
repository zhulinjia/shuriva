import { subviewOf } from "@shared/workspace-subviews"
import { useTransformProposal } from "./runtime/transforms/use-proposal"
import { recordEdit } from "@shared/recent-edits"
import { useQueryClient } from "@tanstack/react-query"
import { browserSession } from "@/services/api/session-lifecycle"
import { workspaceResultsKey } from "../queries"
import { useEffect, useRef, useState } from "react"
import type { HistoryAction } from "@shared/schemas/workspace-requests"
import type { OnEditSaved } from "./use-workspace-draft"
import type { WorkspaceInputs } from "./workspace-inputs"
import { MAX_ASSISTANT_DATASOURCES, type AssistantBlock, type AssistantTurn } from "@shared/schemas/assistant-turn"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import type { AiMessage } from "./ai-sidebar"
import { selectedCountFeedback } from "./count-draft-changes"
import { currentPageError, displayEdit, savedDisplayFeedback } from "./display-feedback"
import { styleChanges } from "./table-edit-review"
import { componentReadKey } from "./runtime/workspace-filter-state"
import { requiresBindingReview, reviewWorkspaceEdit, type EditReview } from "./review-workspace-edit"
import { useAssistantContext } from "./use-assistant-context"
import { useAssistantTurn, type AssistantReply } from "./use-assistant-turn"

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

function replyMessages(reply: AssistantReply, previous: WorkspaceDocument | null, target?: string): AiMessage[] {
    const text = target ? `「${target}」 ${reply.instruction}` : reply.instruction
    const messages: AiMessage[] = [{ role: "user", text }]
    const blocks = reply.blocks.filter((block) => block.kind !== "draft")
    const candidate = reply.blocks.find((block) => block.kind === "draft")
    if (blocks.length) messages.push({ role: "assistant", reply: { ...reply, blocks } })
    else if (candidate?.presentation === "live") messages.push({ role: "assistant", text: liveFeedback(candidate, previous) })
    return messages
}

function boundSources(document: WorkspaceDocument | null) {
    return [...new Set(document?.queries.map((query) => query.datasourceId))]
}

type AssistantOptions = {
    inputs: WorkspaceInputs
    workspaceId?: string
    draft: WorkspaceDocument | null
    sourceNames: ReadonlyMap<string, string>
    initialSourceIds?: string[]
    aiModel?: AssistantTurn["aiModel"]
    revision?: number
    dirty: boolean
    localRevision: number
    initialAnswer?: AssistantReply
    savingOrRefreshing: boolean
    editingLocked: boolean
    editBlocked?: string
    onApply: (document: WorkspaceDocument, onSaved: OnEditSaved) => boolean
    onExpand: () => void
    onChooseSources: () => void
}

function useInstructions(inputs: WorkspaceInputs, workspaceId?: string) {
    const [instructions, setInstructions] = useState(() => inputs.getInstructions(workspaceId))
    useEffect(() => {
        if (workspaceId) inputs.setInstructions(workspaceId, instructions)
    }, [inputs, workspaceId, instructions])
    return [instructions, setInstructions] as const
}

function editorScope(draft: WorkspaceDocument | null, targetId: string | null, selectedIds: string[], sourceNames: ReadonlyMap<string, string>) {
    const target = draft?.components.find((component) => component.id === targetId && component.type === "count")
    const required = target?.type === "count" ? draft?.queries.filter((query) => query.id === target.queryId) : draft?.queries
    const tooManyRequired = new Set(required?.map((query) => query.datasourceId)).size > MAX_ASSISTANT_DATASOURCES
    const overLimit = selectedIds.length > MAX_ASSISTANT_DATASOURCES
    const missingSelection = selectedIds.some((id) => !sourceNames.has(id))
    const needsSources = !selectedIds.length || overLimit || missingSelection || required?.some((query) => !selectedIds.includes(query.datasourceId))
    const selectionHint = overLimit
        ? `每次 AI 修改最多选择 ${MAX_ASSISTANT_DATASOURCES} 个数据源，请减少选择。`
        : missingSelection ? "请重新核对 AI 数据源选择。"
        : target ? "请选择这张卡片绑定的数据源。" : "请选择当前工作台使用的全部数据源。"
    return { target, tooManyRequired, needsSources, selectionHint }
}

export function useWorkspaceAssistant(options: AssistantOptions) {
    const client = useQueryClient()
    const {
        inputs, workspaceId, revision, localRevision, initialAnswer,
        draft, sourceNames, initialSourceIds, aiModel, savingOrRefreshing, editingLocked, editBlocked, onApply, onExpand, onChooseSources,
    } = options
    // A reopened workspace follows the current bindings. Never widen an explicit source selection.
    const [explicitIds, setSelectedIds] = useState(initialSourceIds)
    const selectedIds = explicitIds ?? boundSources(draft)
    const [targetId, setTargetId] = useState<string | null>(null)
    const [instructions, setInstructions] = useInstructions(inputs, workspaceId)
    const instructionRef = useRef<HTMLTextAreaElement>(null)
    const [messages, setMessages] = useState<AiMessage[]>(() => initialAnswer ? replyMessages(initialAnswer, null) : initialMessages)
    const [separate, setSeparate] = useState<DraftBlock | null>(null)
    const [liveDraft, setLiveDraft] = useState(() => initialAnswer?.blocks.some(
        (block) => block.kind === "draft" && block.presentation === "live",
    ) ?? false)
    const [review, setReview] = useState<EditReview | null>(null)
    const turnScope = JSON.stringify([selectedIds, aiModel, targetId, workspaceId, revision, localRevision])
    const proposal = useTransformProposal(turnScope)
    const turn = useAssistantTurn(turnScope)
    const scope = (id?: string, version?: number, local?: number) => JSON.stringify([selectedIds, targetId, id, version, local])
    const context = useAssistantContext(scope(workspaceId, revision, options.dirty ? localRevision : undefined), JSON.stringify(aiModel ?? null), undefined, "edit")
    const busy = savingOrRefreshing || turn.processing || !!review || !!separate
    const resetGeneration = turn.reset
    const { target, tooManyRequired, needsSources, selectionHint } = editorScope(draft, targetId, selectedIds, sourceNames)

    function selectTarget(id: string | null) {
        if (busy || editingLocked || editBlocked) return
        setTargetId(id)
        context.clear()
        onExpand()
        resetGeneration()
        requestAnimationFrame(() => instructionRef.current?.focus())
    }

    function submit(instruction: string, clearSubmitted: () => void) {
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
            continuation: context.next,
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
            // An edit proposal can carry optimistic model prose. For private column
            // edits show only the request until the write acknowledges the actual diff.
            const visible = presentationEdit ? { ...answer, blocks: [] } : editing ? answer : reply
            setMessages((current) => [...current, ...replyMessages(visible, draft, target?.title)])
            if (presentationEdit) context.clear()
            else context.remember(answer)
            if (!candidate) return clearSubmitted()
            const { document } = candidate
            if (candidate.mode === "create") {
                setSeparate(candidate)
                if (candidate.presentation === "live") clearSubmitted()
                return
            }
            const recentView = document.components.find(item => {
                const view = subviewOf(item)
                if (!view || item.type === "placeholder") return false
                const prior = draft.components.find(c => c.id === item.id)
                return JSON.stringify(prior) !== JSON.stringify(item) ||
                    JSON.stringify(draft.queries.find(q => q.id === item.queryId)) !==
                    JSON.stringify(document.queries.find(q => q.id === item.queryId))
            })
            const view = subviewOf(recentView)
            function apply() {
                context.clear()
                if (display && display.action !== "mixed") {
                    const readScope = workspaceId && revision !== undefined
                        ? { kind: "saved", version: { id: workspaceId, revision } }
                        : { kind: "draft", binding: componentReadKey(editor.document, display.componentId), baseline: undefined }
                    const issue = currentPageError(client, (sourceId) => [
                        ...workspaceResultsKey(sourceId), browserSession.generation, readScope,
                    ], document, display)
                    if (issue) {
                        setMessages((current) => [...current, { role: "assistant", text: issue }])
                        return
                    }
                }
                setLiveDraft(true)
                const changed = onApply(document, (saved) => {
                    if (presentationEdit) {
                        const feedback = savedDisplayFeedback(document, display, styles, saved, workspaceId, revision)
                        setMessages((current) => [...current, { role: "assistant", text: feedback.message }])
                        if (feedback.verified && !targetId) {
                            context.committed(scope(saved.id, saved.revision), feedback.previousInstruction, recordEdit(editor.document, saved))
                        }
                        return
                    }
                    if (targetId) return
                    const task = [context.next?.goal, context.next?.clarification, text].filter(Boolean).join("\n")
                    const changes = saved.document.components.flatMap((item) => {
                        const before = editor.document.components.find(({ id }) => id === item.id)
                        const view = subviewOf(item)
                        if (view) return recentView?.id === item.id ? ["调整组件 " + view.ownerId + " 的私有明细 " + view.mode] : []
                        if (!before) return [`新增 ${item.type} ${item.id}`]
                        if (item.type === "chart" && before.type === "chart" && before.chartType !== item.chartType) {
                            return [`图表 ${item.id} 从 ${before.chartType} 改为 ${item.chartType}`]
                        }
                        return []
                    })
                    const hint = changes.length ? task + "\n上次实际保存：" + changes.join("，") : task
                    const recent = recordEdit(editor.document, saved, context.next?.objectRef ? undefined : context.recent)
                    context.committed(scope(saved.id, saved.revision), hint.length <= 8000 ? hint : text, recent)
                })
                clearSubmitted()
                if (changed && presentationEdit) return
                const feedback = !changed
                    ? "工作台配置没有变化。"
                    : view ? `已更新「${document.components.find(c => c.id === view.ownerId)?.title}」的明细。点击${view.event === "point" ? "图表数据点" : "查看明细"}即可打开${view.mode === "drawer" ? "侧边栏" : "弹窗"}。`
                    : target ? selectedCountFeedback(editor.document, document, target.id) : "修改已应用。"
                setMessages((current) => [...current, { role: "assistant", text: feedback }])
            }
            const reviewStyle = styles.length > 0 && !candidate.styleConfirmed && !display
            if (reviewStyle || display?.action === "mixed" || requiresBindingReview(draft, document)) {
                const changes = reviewWorkspaceEdit(draft, document, sourceNames)
                const description = reviewStyle
                    ? "此次提议调整条件样式或字典映射，未设置按条件替换文字的规则。请核对后再保存。"
                    : display ? "此次变更还会影响已保存的显示规则，请核对后再保存。" : undefined
                setReview({ changes, apply, description })
            } else apply()
        }, context.invalidate)
    }

    const blocked = editBlocked ?? (tooManyRequired
        ? `工作台绑定的数据源超过 ${MAX_ASSISTANT_DATASOURCES} 个，暂不支持用 AI 整体修改。`
        : !aiModel ? "请选择可用的生成模型。" : undefined)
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
        dismissReview: () => setReview(null),
        selectedIds,
        onConfirmSources(ids: string[]) {
            context.clear()
            setSelectedIds(ids)
            resetGeneration()
        },
        editCount: { targetId, disabled: !!editBlocked || busy || editingLocked, select: selectTarget },
        sidebar: {
            script: proposal.current && { checking: proposal.current.checking, dismiss: proposal.dismiss },
            context,
            instruction: instructions.get(targetId) ?? "",
            updateInstruction: (value: string) => setInstructions((previous) => updateInstruction(previous, targetId, value)),
            messages,
            instructionRef,
            targetTitle: target?.title,
            onClearTarget: () => selectTarget(null),
            sourceCount: selectedIds.length,
            pending: turn.processing,
            onCancel: turn.cancel,
            disabled: !!blocked || editingLocked || savingOrRefreshing || !!review || !!proposal.current,
            error: blocked ?? (needsSources ? selectionHint : turn.error),
            diagnostic: blocked || needsSources ? undefined : turn.diagnostic,
            onEditAfterError: turn.error ? resetGeneration : undefined,
            onChooseSources,
            onSubmit: submit,
        },
        tableEdited() {
            context.clear()
            resetGeneration()
        },
        historyApplied(document: WorkspaceDocument, direction?: HistoryAction) {
            if (!document.components.some((item) => item.id === targetId && item.type === "count")) setTargetId(null)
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
            setMessages(initialMessages)
            resetGeneration()
        },
    }
}
