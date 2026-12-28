import type { WorkspaceDocument, WorkspaceQuery } from "../../../../shared/schemas/workspace.js"
import { recordLayoutFields, recordVisibleFields, type RecordLayout } from "../../../../shared/schemas/workspace-blocks/record-view.js"
import { defaultLayout, layoutColumns } from "../../../components/workspace-blocks/table/columns/preferences.js"
import { hasDisplayOverride } from "../../../components/workspace-blocks/table/record-key.js"

type Block = WorkspaceDocument["components"][number]
type Table = Extract<Block, { type: "table" }>
export type Section = NonNullable<RecordLayout["sections"]>[number]

export { isRecordTable as canEditRecordLayout } from "../../../../shared/record-layout.js"

export function layoutChoices(table: Table, query: WorkspaceQuery) {
    const { originals, defaults } = defaultLayout(query.fields, table.columns)
    return layoutColumns(originals, defaults).filter(column => !column.hidden)
}

export function recordLayoutDraft(table: Table, query: WorkspaceQuery) {
    const view = table.recordView
    const current = view?.kind === "cards" || view?.kind === "list" ? view : undefined
    const choices = layoutChoices(table, query)
    return {
        kind: current?.kind ?? ("table" as const),
        titleField: current?.titleField ?? choices.find(c => c.field !== query.identity)?.field ?? choices[0]?.field ?? "",
        subtitleField: current?.subtitleField ?? "",
        statusField: current?.statusField ?? "",
        emphasis: current?.emphasis ?? [],
        custom: !!current?.sections,
        sections: current?.sections ?? [],
    }
}
export type LayoutDraft = ReturnType<typeof recordLayoutDraft>

export function configuredView(draft: LayoutDraft): RecordLayout | undefined {
    if (draft.kind === "table") return
    return {
        kind: draft.kind, titleField: draft.titleField,
        ...(draft.subtitleField && { subtitleField: draft.subtitleField }),
        ...(draft.statusField && { statusField: draft.statusField }),
        ...(draft.emphasis.length && { emphasis: draft.emphasis }),
        ...(draft.custom && { sections: draft.sections.map(section => ({ ...section, title: section.title.trim() })) }),
    }
}

export function inspectLayout(table: Table, view: RecordLayout | undefined, visible: string[]) {
    const assigned = view ? recordLayoutFields(view) : []
    const used = new Set(assigned)
    const shown = new Set(recordVisibleFields(view, visible))
    const form = table.form
    const blocked = form?.updateEntry ? form.fields.filter(({ field }) => field !== form.keyField &&
        (!shown.has(field) || hasDisplayOverride(table, field) ||
            !!view && table.columns?.some(c => c.field === field && c.format === "maskedPhone"))).map(f => f.field) : []
    let error = ""
    if (view && !view.titleField) error = "请选择主标题。"
    else if (assigned.length !== used.size) error = "同一字段只能使用一次，请移除重复字段。"
    else if (assigned.some(field => !visible.includes(field))) error = "所选字段已隐藏，请移除该字段或先在表格中显示它。"
    else if (view?.sections?.some(section => !section.title || !section.fields.length)) error = "请为每个分组填写名称并选择至少一个字段。"
    return { used, shown, blocked, error }
}
