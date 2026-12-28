import { borrowLayout, isRecordTable } from "../../../shared/record-layout.js"
import { recordLayoutFields, recordViewSchema, type RecordLayout } from "../../../shared/schemas/workspace-blocks/record-view.js"
import type { WorkspaceDocument } from "../../../shared/schemas/workspace.js"
import type { RecordEdit } from "./schemas/record-edit.js"

function move(view: RecordLayout, edit: Extract<RecordEdit, { kind: "place" | "remove" }>) {
    const { field } = edit
    if (edit.kind === "remove" && !recordLayoutFields(view).includes(field)) return "请指定当前已配置的展示字段。"
    if (view.titleField === field) {
        if (edit.kind === "place" && edit.area === "title") return
        return "请先指定新的主标题，再移动原主标题。"
    }
    if (view.subtitleField === field) delete view.subtitleField
    if (view.statusField === field) delete view.statusField
    if (view.emphasis) {
        view.emphasis = view.emphasis.filter(f => f !== field)
        if (!view.emphasis.length) delete view.emphasis
    }
    for (const section of view.sections ?? []) section.fields = section.fields.filter(f => f !== field)
    if (edit.kind === "remove") return
    switch (edit.area) {
        case "title": view.titleField = field; return
        case "subtitle": view.subtitleField = field; return
        case "status": view.statusField = field; return
        case "emphasis":
        case "section": {
            const list = edit.area === "emphasis" ? view.emphasis ??= [] : view.sections?.[edit.titleRef! - 1]?.fields
            if (!list) return "找不到指定分组，请重新核对当前展示。"
            const index = edit.before ? list.indexOf(edit.before) : list.length
            if (index < 0) return "请指定同一区域中的另一个字段作为插入位置。"
            list.splice(index, 0, field)
        }
    }
}

// One reference is resolved against the current revision. Never send stored
// group names or private presentation settings back through a model replay.
export function editRecordLayout(document: WorkspaceDocument,
    table: Extract<WorkspaceDocument["components"][number], { type: "table" }>, edit: RecordEdit) {
    if (edit.kind === "borrow") return borrowLayout(document, table, edit)
    const query = document.queries.find(q => q.id === table.queryId)
    if (!isRecordTable(table, query)) return "请选择独立的普通记录组件。"
    const view = table.recordView
    if (view?.kind !== "cards" && view?.kind !== "list") return "请先选择一张已有的卡片或列表。"
    if (edit.kind === "section" || edit.kind === "removeSection") {
        const index = edit.titleRef - 1
        const section = view.sections?.[index]
        if (!section) return "指定分组在当前组件中不存在，请重新核对后修改。"
        if (edit.kind === "removeSection") view.sections!.splice(index, 1)
        else {
            if (edit.title) section.title = edit.title
            if (edit.columns) section.columns = edit.columns
        }
    } else {
        const issue = move(view, edit)
        if (issue) return issue
        if (view.sections?.some(s => !s.fields.length)) return "移动后分组会变为空，请先补充字段或明确移除该分组。"
    }
    if (!recordViewSchema.safeParse(view).success) return "重点字段最多四项，请核对字段数量和分组。"
    if (recordLayoutFields(view).some(field => !query?.fields.includes(field) || table.columns?.some(c => c.field === field && c.hidden))) {
        return "请使用当前查询中可见的输出字段。"
    }
}
