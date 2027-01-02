import { hasRowIdentity, workspaceDocumentSchema, type WorkspaceDocument } from "../../../../shared/schemas/workspace.js"
import type { RecordForm } from "../../../../shared/schemas/database.js"
import { blockOwner } from "../../../../shared/workspace-subviews.js"
import { placeAfter, syncLayout } from "../../../../shared/workspace-layout.js"
import { createClientId } from "../../../../shared/client-id.js"
import { descendants, duplicateComponent } from "../../../../shared/duplicate-component.js"
import { borrowLayout } from "../../../../shared/record-layout.js"
import type { BorrowLayout } from "../../../../shared/schemas/record-layout.js"
import type { Detail } from "./detail-settings.js"
import type { RecordLayout } from "../../../../shared/schemas/workspace-blocks/record-view.js"
import { canEditRecordLayout } from "./record-layout-editor.js"

type Component = WorkspaceDocument["components"][number]
export type ComponentChange = { action: "rename"; title: string } | { action: "duplicate" } | { action: "insert"; form: RecordForm } |
    { action: "recordActions"; insert: boolean; updateEntry?: RecordForm["updateEntry"]; fields: RecordForm["fields"] } |
    { action: "recordLayout"; view?: RecordLayout } |
    { action: "borrowLayout"; input: BorrowLayout } |
    { action: "sections"; sections: NonNullable<Detail["sections"]>; keyField?: string } |
    { action: "remove" } | { action: "visibility"; hidden: boolean }

// Keep the ownership graph independent of component order. A table inside a drawer can own a row detail.
export function hiddenComponentIds(document: WorkspaceDocument) {
    return descendants(document, new Set(document.components.filter(c => c.layout?.hidden).map(c => c.id)))
}

function remove(document: WorkspaceDocument, target: Component) {
    const ids = descendants(document, new Set([target.id]))
    const used = new Set<string>()
    document.components = document.components.filter(item => {
        if (ids.has(item.id)) {
            if ("transforms" in item && item.transforms?.length) throw new Error("请先移除「" + item.title + "」的显示脚本。")
            return false
        }
        if (item.type !== "placeholder") used.add(item.queryId)
        return true
    })
    document.queries = document.queries.filter(query => used.has(query.id))
    if (!document.apiActions?.length && !used.size) throw new Error("请至少保留一个数据组件或接口操作。")
    if (document.actions) {
        document.actions = document.actions.filter(action => !ids.has(action.trigger.componentId))
        if (!document.actions.length) delete document.actions
    }
}

function addInsert(document: WorkspaceDocument, target: Component, form: RecordForm) {
    if (target.type !== "table" || blockOwner(target) || !form.standalone) throw new Error("请从普通表格添加新增入口。")
    const original = document.queries.find(q => q.id === target.queryId)
    const fields = [...new Set([form.keyField, ...form.fields.map(field => field.field)])]
    if (!original || !hasRowIdentity(original) || !fields.every(name => original.fields.includes(name))) {
        throw new Error("请确认表格中包含主键和所有待填写字段。")
    }
    const queryId = createClientId()
    document.queries.push({ ...structuredClone(original), id: queryId, limit: 1, offset: 0 })
    const id = createClientId()
    document.components.splice(document.components.indexOf(target) + 1, 0, {
        type: "table", id, queryId, title: "新增 · " + target.title.slice(0, 115),
        form: { ...form, operations: ["insert"] },
    })
    placeAfter(document, target.id, id)
}

function setRecordActions(document: WorkspaceDocument, target: Component, change: Extract<ComponentChange, { action: "recordActions" }>) {
    if (target.type !== "table" || blockOwner(target) || target.form?.standalone) throw new Error("请选择独立的普通表格。")
    const query = document.queries.find(q => q.id === target.queryId)
    if (!query?.identity || !hasRowIdentity(query)) throw new Error("请先核对查询的主键。")
    const { insert, updateEntry, fields } = change
    if (updateEntry && target.period) throw new Error("请先移除统计时段，再设置编辑操作。")
    // This editor only manages insert/update. Keep the existing delete action and button order.
    const operations = target.form?.operations.filter(op => op === "delete" || (op === "insert" ? insert : !!updateEntry)) ?? []
    if (insert && !operations.includes("insert")) operations.push("insert")
    if (updateEntry && !operations.includes("update")) operations.push("update")
    if (!operations.length) delete target.form
    else target.form = {
        keyField: query.identity, operations, ...(updateEntry && { updateEntry }),
        fields: insert ? fields : updateEntry ? fields.filter(item => item.field !== query.identity) : [],
    }
}

export function manageComponent(input: WorkspaceDocument, id: string, change: ComponentChange): WorkspaceDocument {
    const document = structuredClone(input)
    const target = document.components.find(item => item.id === id)
    if (!target) throw new Error("组件已变化，请重新选择。")
    switch (change.action) {
        case "remove":
            remove(document, target)
            syncLayout(document)
            break
        case "duplicate": {
            duplicateComponent(document, target)
            break
        }
        case "borrowLayout": {
            if (target.type !== "table") throw new Error("请选择普通记录组件。")
            const issue = borrowLayout(document, target, change.input)
            if (issue) throw new Error(issue)
            break
        }
        case "insert": addInsert(document, target, change.form); break
        case "recordActions": setRecordActions(document, target, change); break
        case "recordLayout": {
            const query = target.type === "table" ? document.queries.find(q => q.id === target.queryId) : undefined
            if (!canEditRecordLayout(target, query)) throw new Error("请从独立的表格、列表或卡片调整记录展示。")
            if (change.view) target.recordView = change.view
            else delete target.recordView
            break
        }
        case "sections":
            if (target.type === "detail") target.sections = change.sections
            else if (target.type === "table" && change.keyField && !target.form?.standalone && !target.rowsFrom) {
                document.components.push({ id: createClientId(), type: "detail", title: "记录详情", queryId: target.queryId,
                    rowFrom: { componentId: id, keyField: change.keyField }, sections: change.sections })
            } else throw new Error("请选择普通表格或详情。")
            break
        case "rename":
            target.title = change.title.trim()
            if (!target.title || target.title.length > 120) throw new Error("请填写 1 到 120 个字符的组件名称。")
            break
        case "visibility":
            if (change.hidden) target.layout = { hidden: true }
            else delete target.layout
            break
    }
    return validateDocument(document)
}

function validateDocument(document: WorkspaceDocument): WorkspaceDocument {
    if (document.queries.length > 20 || document.components.length > 40) throw new Error("一个工作台最多支持 20 个查询和 40 个组件。")
    const parsed = workspaceDocumentSchema.safeParse(document)
    if (!parsed.success) {
        const reason = parsed.error.issues[0]?.message
        throw new Error(reason && /[\u4e00-\u9fff]/.test(reason) ? reason : "请检查组件的查询、明细或操作绑定。")
    }
    return parsed.data
}
