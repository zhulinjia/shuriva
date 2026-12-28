import type { WorkspaceDocument } from "../../../../shared/schemas/workspace.js"
import { viewLabels, type RecordView } from "../../../../shared/schemas/workspace-blocks/record-view.js"
import { inspectLayout, layoutChoices } from "./record-layout-editor.js"

type Block = WorkspaceDocument["components"][number]

function viewOf(block?: Block) {
    return block?.type === "table" ? block.recordView : undefined
}

function isLayout(view?: RecordView) {
    return view?.kind === "cards" || view?.kind === "list"
}

function describe(view?: RecordView) {
    if (!view) return "表格"
    if (!isLayout(view)) return viewLabels[view.kind]
    const parts = [
        `标题 ${view.titleField}`,
        view.subtitleField && `副标题 ${view.subtitleField}`,
        view.statusField && `状态 ${view.statusField}`,
        view.emphasis && `重点 ${view.emphasis.join("、")}`,
        view.sections === undefined ? "其余沿用表格可见列" : !view.sections.length ? "不展示其他字段" :
            view.sections.map(group => `${group.title}（${group.columns} 列）${group.fields.join("、")}`).join("，"),
    ]
    return `${viewLabels[view.kind]}（${parts.filter(Boolean).join("，")}）`
}

export function recordLayoutChanges(before: WorkspaceDocument, after: WorkspaceDocument) {
    const previous = new Map(before.components.map(block => [block.id, block]))
    return after.components.flatMap(block => {
        if (block.type !== "table") return []
        const original = previous.get(block.id)
        const prior = viewOf(original)
        const next = block.recordView
        if (!isLayout(prior) && !isLayout(next) || JSON.stringify(prior) === JSON.stringify(next)) return []
        const from = original?.type === "table" ? `从${describe(prior)}改为` : "使用"
        const changes = [`「${block.title}」${from}${describe(next)}`]
        if (isLayout(next) && block.form?.updateEntry) {
            const query = after.queries.find(q => q.id === block.queryId)
            if (query && inspectLayout(block, next, layoutChoices(block, query).map(c => c.field)).blocked.length) {
                changes.push(`「${block.title}」无法在此视图预填单条编辑。请展示可编辑的原始字段，或切回表格检查列设置。`)
            }
        }
        return changes
    })
}
