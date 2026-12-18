import { isPlainRowsQuery, workspaceDocumentSchema, type WorkspaceDocument } from "../../../../shared/schemas/workspace.js"
import type { RecordForm } from "../../../../shared/schemas/database.js"
import { blockOwner } from "../../../../shared/workspace-subviews.js"
import { createClientId } from "../../../../shared/client-id.js"
import { buildMetricQuery } from "../../../../shared/business-metric.js"
import type { BusinessRule } from "../../../../shared/schemas/source-semantics.js"

import type { WorkspaceTableColumn } from "../../../../shared/schemas/workspace-blocks/table.js"
import type { Detail } from "./detail-settings.js"
import { displayName, metricDisplay } from "./business-display.js"

type Component = WorkspaceDocument["components"][number]
export type ComponentChange = { action: "rename"; title: string } | { action: "duplicate" } | { action: "insert"; form: RecordForm } |
    { action: "sections"; sections: NonNullable<Detail["sections"]>; keyField?: string } |
    { action: "display"; columns: WorkspaceTableColumn[] } | { action: "remove" } | { action: "visibility"; hidden: boolean }

// Keep the ownership graph independent of component order. A table inside a drawer can own a row detail.
function descendants(document: WorkspaceDocument, ids: Set<string>) {
    const children = new Map<string, string[]>()
    for (const item of document.components) {
        const parent = blockOwner(item)
        if (parent) children.set(parent, [...children.get(parent) ?? [], item.id])
    }
    for (const id of ids) for (const child of children.get(id) ?? []) ids.add(child)
    return ids
}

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

function remapReferences(item: Component, ids: Map<string, string>) {
    if (item.type === "placeholder") return
    if (item.subview) item.subview.ownerId = ids.get(item.subview.ownerId) ?? item.subview.ownerId
    const ref = item.type === "table" ? item.rowsFrom : item.type === "detail" ? item.rowFrom : undefined
    if (ref) ref.componentId = ids.get(ref.componentId) ?? ref.componentId
    if ("transforms" in item) delete item.transforms
    if (item.type !== "table") return
    for (const column of item.columns ?? []) {
        if (!column.displayPlan) continue
        delete column.displayPlan.bindingFingerprint
        for (const rule of column.displayPlan.rules) rule.id = createClientId()
    }
}

function duplicate(document: WorkspaceDocument, target: Component) {
    if (target.type === "detail" && target.rowFrom) throw new Error("每张表只能设置一个选中行详情。请复制所属表格。")
    const branch = descendants(document, new Set([target.id]))
    const ids = new Map([...branch].map(id => [id, createClientId()]))
    const queries = new Map<string, string>()
    const copies = structuredClone(document.components.filter(item => ids.has(item.id)))
    for (const item of copies) {
        if (item.id === target.id) item.title = item.title.slice(0, 117) + " 副本"
        item.id = ids.get(item.id)!
        remapReferences(item, ids)
        if (item.type === "placeholder") continue
        let queryId = queries.get(item.queryId)
        if (!queryId) {
            const query = document.queries.find(q => q.id === item.queryId)
            if (!query) throw new Error("找不到要复制的查询。")
            queryId = createClientId()
            queries.set(item.queryId, queryId)
            document.queries.push({ ...structuredClone(query), id: queryId })
        }
        item.queryId = queryId
    }
    document.components.splice(document.components.indexOf(target) + 1, 0, ...copies)
}

function addInsert(document: WorkspaceDocument, target: Component, form: RecordForm) {
    if (target.type !== "table" || blockOwner(target) || !form.standalone) throw new Error("请从普通表格添加新增入口。")
    const original = document.queries.find(q => q.id === target.queryId)
    const fields = [...new Set([form.keyField, ...form.fields.map(field => field.field)])]
    if (!original || !isPlainRowsQuery(original) || !fields.every(name => original.fields.includes(name))) {
        throw new Error("请确认表格中包含主键和所有待填写字段。")
    }
    const queryId = createClientId()
    document.queries.push({ id: queryId, datasourceId: original.datasourceId, table: original.table, fields, filters: [], limit: 1, offset: 0 })
    document.components.splice(document.components.indexOf(target) + 1, 0, {
        type: "table", id: createClientId(), queryId, title: "新增 · " + target.title.slice(0, 115),
        form: { ...form, operations: ["insert"] },
    })
}

export function manageComponent(input: WorkspaceDocument, id: string, change: ComponentChange): WorkspaceDocument {
    const document = structuredClone(input)
    const target = document.components.find(item => item.id === id)
    if (!target) throw new Error("组件已变化，请重新选择。")
    switch (change.action) {
        case "remove": remove(document, target); break
        case "duplicate": duplicate(document, target); break
        case "insert": addInsert(document, target, change.form); break
        case "sections":
            if (target.type === "detail") target.sections = change.sections
            else if (target.type === "table" && change.keyField && !target.form?.standalone && !target.rowsFrom) {
                document.components.push({ id: createClientId(), type: "detail", title: "记录详情", queryId: target.queryId,
                    rowFrom: { componentId: id, keyField: change.keyField }, sections: change.sections })
            } else throw new Error("请选择普通表格或详情。")
            break
        case "display": {
            if (target.type !== "table") throw new Error("请先选择表格。")
            const columns = new Map(target.columns?.map(column => [column.field, column]))
            for (const column of change.columns) columns.set(column.field, column)
            target.columns = [...columns.values()]
            break
        }
        case "rename":
            target.title = change.title.trim()
            if (!target.title || target.title.length > 120) throw new Error("请填写 1 到 120 个字符的组件名称。")
            break
        case "visibility":
            if (change.hidden) target.layout = { ...target.layout, hidden: true }
            else if (target.layout?.width) target.layout = { width: target.layout.width }
            else delete target.layout
            break
    }
    return validateDocument(document)
}

export function appendBusinessMetric(document: WorkspaceDocument, rule: BusinessRule, source: string, daily: boolean) {
    if (!document.queries.some(query => !query.api && query.datasourceId === source)) {
        throw new Error("请选择工作台已绑定的数据源。")
    }
    const query = buildMetricQuery(rule, source, createClientId(), daily)
    const name = displayName(rule)
    const field = { field: "metricValue", label: name }
    const ref = { id: createClientId(), queryId: query.id, valueFormat: metricDisplay(rule) }
    const component: Component = daily ? {
        ...ref, type: "chart", title: name + "按日趋势", chartType: "line", xField: "metricDay", yField: field.field,
        fieldLabels: [{ field: "metricDay", label: "日期" }, field],
    } : { ...ref, type: "metric", title: name, field: field.field, fieldLabels: [field] }
    return validateDocument({ ...document, queries: [...document.queries, query], components: [...document.components, component] })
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
