import { useEffect, useRef, useState } from "react"
import type { HistoryAction } from "@shared/schemas/workspace-requests"
import type { WorkspaceInputs } from "./workspace-inputs"
import { MAX_ASSISTANT_DATASOURCES, type AssistantBlock, type AssistantTurn } from "@shared/schemas/assistant-turn"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import type { AiMessage } from "./ai-sidebar"
import { selectedCountFeedback } from "./count-draft-changes"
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
    localRevision: number
    initialAnswer?: AssistantReply
    savingOrRefreshing: boolean
    editingLocked: boolean
    editBlocked?: string
    onApply: (document: WorkspaceDocument) => boolean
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
    const turn = useAssistantTurn(JSON.stringify([selectedIds, aiModel, targetId, revision, localRevision]))
    const context = useAssistantContext(JSON.stringify([selectedIds, targetId, revision, localRevision]), JSON.stringify(aiModel ?? null))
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
        if (!draft || !aiModel || editBlocked || tooManyRequired || !text || busy || editingLocked || context.warning?.expiredLabel || (targetId && !target)) return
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
            editor: workspaceId && revision !== undefined ? { ...editor, kind: "saved", workspaceId, revision } : { ...editor, kind: "newDraft" },
        }, (reply) => {
            const candidate = reply.blocks.find((block) => block.kind === "draft")
            const answer = { ...reply, blocks: reply.blocks.filter((block) => block.kind !== "draft") }
            const editing = candidate?.mode === "edit"
            setMessages((current) => [...current, ...replyMessages(editing ? answer : reply, draft, target?.title)])
            context.remember(answer)
            if (!candidate) return clearSubmitted()
            const { document } = candidate
            if (candidate.mode === "create") {
                setSeparate(candidate)
                if (candidate.presentation === "live") clearSubmitted()
                return
            }
            function apply() {
                context.clear()
                setLiveDraft(true)
                const changed = onApply(document)
                clearSubmitted()
                const feedback = !changed
                    ? "工作台配置没有变化。"
                    : target ? selectedCountFeedback(editor.document, document, target.id) : "修改已应用。"
                setMessages((current) => [...current, { role: "assistant", text: feedback }])
            }
            if (requiresBindingReview(draft, document)) {
                const changes = reviewWorkspaceEdit(draft, document, sourceNames)
                setReview({ changes, apply })
            } else apply()
        }, context.invalidate)
    }

    const blocked = editBlocked ?? (tooManyRequired
        ? `工作台绑定的数据源超过 ${MAX_ASSISTANT_DATASOURCES} 个，暂不支持用 AI 整体修改。`
        : !aiModel ? "请选择可用的生成模型。" : undefined)
    return {
        busy,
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
            disabled: !!blocked || editingLocked || savingOrRefreshing || !!review,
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
