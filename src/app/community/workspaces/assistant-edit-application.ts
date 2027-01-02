import type { Dispatch, SetStateAction } from "react"
import { layoutRoot } from "@shared/workspace-layout"
import { subviewOf } from "@shared/workspace-subviews"
import { recordEdit } from "@shared/recent-edits"
import type { AssistantBlock } from "@shared/schemas/assistant-turn"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import type { StoredWorkspace } from "@shared/schemas/workspace-response"
import type { AiMessage } from "./ai-sidebar"
import type { AssistantContext } from "./use-assistant-context"
import type { OnEditSaved } from "./use-workspace-draft"
import type { AssistantReply } from "./use-assistant-turn"
import { selectedCountFeedback } from "./count-draft-changes"
import { leavesSubview, requiresBindingReview, reviewWorkspaceEdit, type EditReview } from "./review-workspace-edit"

type Edit = {
    candidate: Extract<AssistantBlock, { kind: "draft" }>
    answer: AssistantReply
    reviewRequired: boolean
    context: AssistantContext
    draft: WorkspaceDocument
    scope: (id: string, version: number) => string
    target?: { id: string }
    sourceNames: ReadonlyMap<string, string>
    onApply: (document: WorkspaceDocument, onSaved: OnEditSaved) => boolean
    clearSubmitted: () => void
    setMessages: Dispatch<SetStateAction<AiMessage[]>>
    setReview: (value: EditReview) => void
}

function changedSubview(draft: WorkspaceDocument, document: WorkspaceDocument) {
    return document.components.find(item => {
        const view = subviewOf(item)
        if (!view || item.type === "placeholder") return false
        const prior = draft.components.find(c => c.id === item.id)
        return JSON.stringify(prior) !== JSON.stringify(item) ||
            JSON.stringify(draft.queries.find(q => q.id === item.queryId)) !==
            JSON.stringify(document.queries.find(q => q.id === item.queryId))
    })
}

// Only an acknowledged save may advance the context to the new revision.
function rememberEdit(edit: Edit, saved: StoredWorkspace) {
    const { context, draft, scope } = edit
    context.committed(scope(saved.id, saved.revision), recordEdit(draft, saved, context.recent), undefined, edit.answer)
}

function applyEdit(edit: Edit, recentView: ReturnType<typeof changedSubview>) {
    const {
        candidate: { document }, draft, target,
        setMessages, onApply, clearSubmitted,
    } = edit
    const view = subviewOf(recentView)
    const changed = onApply(document, saved => {
        rememberEdit(edit, saved)
        const feedback = view ? `已更新「${document.components.find(c => c.id === view.ownerId)?.title}」的明细。点击${view.event === "point" ? "图表数据点" : "查看明细"}即可打开${view.mode === "drawer" ? "侧边栏" : "弹窗"}。`
            : target && draft.components.some(item => item.id === target.id && item.type === "count")
                ? selectedCountFeedback(draft, document, target.id) : "修改已保存。"
        setMessages(current => {
            const next = [...current]
            if (edit.answer.blocks.length || edit.answer.feedback?.taskProgress) next.push({ role: "assistant", reply: edit.answer })
            next.push({ role: "assistant", text: feedback })
            return next
        })
    })
    clearSubmitted()
    if (!changed) setMessages(current => [...current, { role: "assistant", text: "工作台配置没有变化。" }])
}

function layoutSignature(document: WorkspaceDocument) {
    return JSON.stringify([layoutRoot(document), document.components.flatMap(c =>
        c.layout?.hidden ? [[c.id, "hidden"]] : "pageFilters" in c && c.pageFilters?.length ? [[c.id, "filters"]] : [])])
}

export function reviewAssistantEdit(edit: Edit) {
    const { candidate, draft, context, sourceNames, setReview } = edit
    const { document } = candidate
    const recentView = changedSubview(draft, document)
    const apply = () => applyEdit(edit, recentView)
    const last = context.recent?.turns[0]
    const leaving = last?.length === 1 && last[0]?.subviewId && leavesSubview(draft, document, last[0].subviewId)
    const reuse = candidate.reuse
    if (reuse || edit.reviewRequired || leaving || requiresBindingReview(draft, document)) {
        const changes = reviewWorkspaceEdit(draft, document, sourceNames)
        if (reuse) {
            const from = draft.components.find(c => c.id === reuse.sourceId)?.title
            const to = document.components.find(c => c.id === reuse.targetId)?.title
            changes.unshift(reuse.kind === "copy" ? `复制「${from}」为「${to}」，独立保存查询，不复制写入入口、操作授权或脚本。` :
                `「${to}」借用「${from}」的展示。请核对字段对应关系，原查询与操作保持不变。\n` +
                reuse.fields.map(pair => pair.from + " → " + pair.to).join("、"))
        }
        const description = leaving
            ? "上次调整的是组件内的明细表。本次将修改明细表以外的内容，请确认修改范围。"
            : edit.reviewRequired ? "请核对本次修改范围和内容，确认后再保存。" : undefined
        const layoutPreview = layoutSignature(draft) !== layoutSignature(document) ? document : undefined
        setReview({ changes, apply, description, layoutPreview, progress: edit.answer.feedback?.taskProgress })
    } else apply()
}
