import type { BorrowLayout } from "./schemas/record-layout.js"
import { recordLayoutFields, type RecordLayout } from "./schemas/workspace-blocks/record-view.js"
import type { WorkspaceDocument, WorkspaceQuery, WorkspaceTableColumn } from "./schemas/workspace.js"

type Block = WorkspaceDocument["components"][number]
type Table = Extract<Block, { type: "table" }>

export function isRecordTable(item: Block, query?: WorkspaceQuery): item is Table {
    return item.type === "table" && !item.rowsFrom && !item.subview && !item.form?.standalone &&
        !!query && query.id === item.queryId && !query.api &&
        (!item.recordView || item.recordView.kind === "cards" || item.recordView.kind === "list")
}

export function layoutSources(document: WorkspaceDocument, targetId: string) {
    return document.components.flatMap(item => {
        if (item.id === targetId || item.type !== "table" || item.layout?.hidden) return []
        const query = document.queries.find(q => q.id === item.queryId)
        const view = item.recordView
        if (!isRecordTable(item, query) || !view || view.kind !== "cards" && view.kind !== "list") return []
        const fields = recordLayoutFields(view)
        if (item.columns?.some(c => c.hidden && fields.includes(c.field))) return []
        return [{ item, view, fields }]
    })
}

// Only explicit roles travel. Inherited body fields continue to come from the
// destination table. Group names, rules and value mappings can be private.
function mappedLayout(view: RecordLayout, names: Map<string, string>): RecordLayout {
    const map = (field: string) => names.get(field)!
    return {
        kind: view.kind, titleField: map(view.titleField),
        ...(view.subtitleField && { subtitleField: map(view.subtitleField) }),
        ...(view.statusField && { statusField: map(view.statusField) }),
        ...(view.emphasis && { emphasis: view.emphasis.map(map) }),
        ...(view.sections && { sections: view.sections.map(({ fields, columns }, index) => ({
            title: "分组 " + (index + 1), columns, fields: fields.map(map),
        })) }),
    }
}

const portable = new Set(["date", "datetime", "datetimeMinute", "number", "currency", "percent", "duration",
    "relativeTime", "progress", "rating", "boolean", "badge", "tags"])

function borrowFormats(source: Table, target: Table, names: Map<string, string>) {
    const columns = new Map(target.columns?.map(c => [c.field, c]))
    for (const [from, field] of names) {
        const original = source.columns?.find(c => c.field === from)
        const next = columns.get(field)
        if (!original?.format || !portable.has(original.format) || original.displayPlan || original.dictionary ||
            original.scale && original.scale !== "unit" ||
            next?.format || next?.scale || next?.precision !== undefined || next?.timeZone || next?.currency ||
            next?.displayPlan || next?.dictionary || source.transforms?.some(t => t.target === from) ||
            target.transforms?.some(t => t.target === field)) continue
        const column: WorkspaceTableColumn = { ...next, field, format: original.format }
        for (const key of ["precision", "currency", "timeZone"] as const) {
            if (original[key] !== undefined) Object.assign(column, { [key]: original[key] })
        }
        columns.set(field, column)
    }
    if (columns.size) target.columns = [...columns.values()]
}

// Apply to a disposable draft only. Never install a reference to the source.
export function borrowLayout(document: WorkspaceDocument, target: Table, input: BorrowLayout) {
    const query = document.queries.find(q => q.id === target.queryId)
    const source = layoutSources(document, target.id).find(s => s.item.id === input.sourceId)
    if (!source || !query || !isRecordTable(target, query)) return "请选择本工作台可用的卡片或列表，以及另一张普通记录表。"
    const names = new Map(input.fields.map(({ from, to }) => [from, to]))
    const hidden = new Set(target.columns?.filter(c => c.hidden).map(c => c.field))
    if (names.size !== input.fields.length || names.size !== source.fields.length ||
        new Set(names.values()).size !== names.size || source.fields.some(field => !names.has(field)) ||
        input.fields.some(({ to }) => !query.fields.includes(to) || hidden.has(to))) {
        return "请为每个展示字段选择一个不重复的目标可见字段。缺少对应字段时，请先调整目标查询或列设置。"
    }
    target.recordView = mappedLayout(source.view, names)
    if (input.formats) borrowFormats(source.item, target, names)
}
