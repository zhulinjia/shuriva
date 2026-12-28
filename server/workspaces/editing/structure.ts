import { withOwnedViews } from "../../../shared/workspace-subviews.js"
import { allowsPatch, supportsEdit } from "../../../shared/schemas/workspace-blocks/capabilities.js"
import { compatibleScale } from "../../../shared/schemas/workspace-blocks/table-format.js"
import { supportsColumnFormat } from "../../../shared/schemas/workspace-blocks/value-format.js"
import type { WorkspaceDocument, WorkspaceTableColumn } from "../../../shared/schemas/workspace.js"
import { statisticFields } from "../../../shared/schemas/workspace-blocks/statistic-labels.js"
import { occupiesCell, orderVisibleComponents, setComponentWidth } from "../../../shared/workspace-layout.js"
import { patchChart } from "./chart-update.js"
import { editRecordLayout } from "./record-edit.js"
import type { StructureOperation } from "./schemas/operations.js"

type Component = WorkspaceDocument["components"][number]

// Only fixed messages and operation paths may leave the replay boundary.
function problem(reason: string, ...path: (string | number)[]) {
    return { reason, path }
}

function rejected(issue: ReturnType<typeof problem>, index?: number) {
    const prefix = index === undefined ? ["operations"] : ["operations", index]
    return { issue: { reason: issue.reason, path: [...prefix, ...issue.path] } }
}

// Both operation shapes patch the same projected fields. Keep unmentioned private display plans and column settings.
function mergeColumns(draft: WorkspaceDocument, component: Component, patches: WorkspaceTableColumn[], replace: boolean, clearDictionaryColors = false) {
    if (component.type !== "table" || !supportsEdit(component, "columns", draft)) return problem("当前组件不支持修改表格列。", "columns")
    const query = draft.queries.find(item => item.id === component.queryId)
    if (!query) return problem("找不到表格绑定的查询，请先检查数据绑定。", "columns")
    if (replace && clearDictionaryColors) return problem("更换查询时不能沿用原字典清色。请先核对新字段的来源和字典。", "clearDictionaryColors")
    const columns = new Map(replace ? [] : component.columns?.map(column => [column.field, column]))
    for (const [index, patch] of patches.entries()) {
        if (!query.fields.includes(patch.field)) return problem("要修改的列不在表格查询结果中，请选择已有列。", "columns", index, "field")
        const merged = { ...columns.get(patch.field), ...patch }
        if (clearDictionaryColors) {
            if (!merged.dictionary?.length || Object.keys(patch).some(key => key !== "field" && key !== "format") ||
                patch.format !== "dictionary") return problem("取消字典颜色只需指定已有字典列的 field 和 format=dictionary。", "columns", index)
            merged.dictionary = merged.dictionary.map(({ value, label }) => ({ value, label }))
        }
        if (patch.format && !patch.scale && !compatibleScale(merged)) delete merged.scale
        if (!compatibleScale(merged)) return problem("列的显示格式与换算比例不匹配，请核对这两项设置。", "columns", index, "scale")
        columns.set(patch.field, merged)
    }
    component.columns = [...columns.values()]
}

export function patchTableColumns(draft: WorkspaceDocument, component: Component, patches: WorkspaceTableColumn[]) {
    return !mergeColumns(draft, component, patches, false)
}

function insert(components: Component[], component: Component, beforeId?: string) {
    const index = beforeId === undefined ? components.length : components.findIndex((item) => item.id === beforeId && occupiesCell(item))
    if (index < 0) return problem("无法定位插入位置，请选择另一个可见组件作为参照。", "beforeId")
    components.splice(index, 0, component)
}

function update(draft: WorkspaceDocument, component: Component, changes: Extract<StructureOperation, { type: "component.update" }>["changes"], replace = false) {
    if (changes.recordEdit) {
        if (component.type !== "table" || !supportsEdit(component, "recordView", draft) || replace || Object.keys(changes).length !== 1) {
            return problem("请单独调整记录展示，保留当前查询与其他设置。", "recordEdit")
        }
        const issue = editRecordLayout(draft, component, changes.recordEdit)
        return issue && problem(issue, "recordEdit")
    }
    if (!allowsPatch(component, changes)) return problem("当前组件不支持这项设置，请核对组件类型和可修改的属性。")
    const { fieldLabels, time, series, splitBy, appearance, analysis, kpi, columns, controls, ...attributes } = changes
    if (columns === null) {
        if (!replace || component.type !== "table" || !supportsEdit(component, "columns", draft)) {
            return problem("只有在更换表格查询时才能清空全部列设置。", "columns")
        }
        delete component.columns
    } else if (columns) {
        const issue = mergeColumns(draft, component, columns, replace)
        if (issue) return issue
    }
    if (controls !== undefined) {
        if (component.type !== "table" || !supportsEdit(component, "controls", draft)) return problem("当前组件不支持修改筛选控件。", "controls")
        if (controls?.length) component.controls = controls
        else delete component.controls
    }
    if (kpi !== undefined) {
        if (component.type !== "count" && component.type !== "metric") return problem("只有计数卡和指标卡支持这项指标设置。", "kpi")
        if (kpi) component.kpi = { ...component.kpi, ...kpi }
        else delete component.kpi
    }
    for (const [key, value] of Object.entries(attributes)) {
        if (value === null) Reflect.deleteProperty(component, key)
        else Object.assign(component, { [key]: value })
    }
    if (appearance !== undefined || analysis !== undefined || series !== undefined || splitBy !== undefined || time) {
        if (component.type !== "chart") return problem("请选择图表再修改图表设置。")
        if (!patchChart(draft, component, { appearance, analysis, series, splitBy, time })) {
            return problem("分组字段不在图表查询结果中，请选择已有字段。", "splitBy")
        }
    }
    if ((component.type === "metric" || component.type === "chart") && (fieldLabels || component.fieldLabels)) {
        const query = draft.queries.find((query) => query.id === component.queryId)
        if (!query) return problem("找不到组件绑定的查询，请先检查数据绑定。", "fieldLabels")
        // Retain unrelated names, pruning only old keys that disappeared after a binding change.
        const fields = statisticFields(component, query)
        const merged = new Map(component.fieldLabels?.filter((entry) => fields.has(entry.field)).map((entry) => [entry.field, entry]))
        for (const [index, entry] of (fieldLabels ?? []).entries()) {
            if (!fields.has(entry.field)) return problem("要改名的字段不在当前统计结果中，请选择已有字段。", "fieldLabels", index, "field")
            merged.set(entry.field, entry)
            const extra = component.type === "chart" && component.series?.find((item) => item.field === entry.field)
            if (extra && extra.label) extra.label = entry.label
        }
        if (merged.size) component.fieldLabels = Array.from(merged.values())
        else delete component.fieldLabels
    }
}

function hasDanglingReference(draft: WorkspaceDocument, removed: Set<string>) {
    if (draft.actions?.some((action) => removed.has(action.trigger.componentId))) return true
    return draft.components.some((item) =>
        (item.type === "detail" && item.rowFrom && removed.has(item.rowFrom.componentId)) ||
        (item.type === "table" && item.rowsFrom && removed.has(item.rowsFrom.componentId)),
    )
}

// A drawer may share its parent table's query. Only queries that require a selected row must stay private to the link.
function requiresSelection(current: WorkspaceDocument, queryId: string) {
    const consumers = current.components.filter((item) => item.type !== "placeholder" && item.queryId === queryId)
    return consumers.length > 0 && consumers.every((item) =>
        (item.type === "table" && item.rowsFrom) || (item.type === "detail" && item.rowFrom),
    )
}

function addComponent(current: WorkspaceDocument, draft: WorkspaceDocument,
    operation: Extract<StructureOperation, { type: "component.add" }>, removed: ReadonlySet<string>) {
    const { queries, components } = draft
    const { component } = operation
    if (removed.has(component.id) || components.some((item) => item.id === component.id)) {
        return problem("新组件的标识已被使用，请为新组件分配独立标识。", "component", "id")
    }
    if (!queries.some((query) => query.id === component.queryId)) return problem("找不到新组件使用的查询，请先添加对应查询。", "component", "queryId")
    if (requiresSelection(current, component.queryId)) return problem("这项查询依赖已选记录，不能用于独立组件。", "component", "queryId")
    if (component.type === "detail" && component.rowFrom) {
        const parent = components.find(item => item.id === component.rowFrom!.componentId)
        if (parent?.type !== "table" || parent.rowsFrom || parent.queryId !== component.queryId ||
            component.panel || component.pageFilters || component.layout || operation.beforeId) {
            return problem("行详情必须使用所属表格的查询，不能单独设置位置、布局或筛选。", "component", "rowFrom")
        }
    }
    return insert(components, component, operation.beforeId)
}

function editColumn(draft: WorkspaceDocument, component: Component,
    operation: Extract<StructureOperation, { type: "column.width" | "column.format" }>) {
    if (component.type !== "table") return problem("请选择表格再修改列设置。", "componentId")
    const query = draft.queries.find((q) => q.id === component.queryId)
    if (!query?.fields.includes(operation.field)) {
        return problem("要修改的列不在表格查询结果中，请选择已有列。", "field")
    }
    const columns = component.columns ??= []
    const index = columns.findIndex((c) => c.field === operation.field)
    const prior = columns[index] ?? { field: operation.field }
    if (operation.type === "column.format") {
        if (!supportsEdit(component, "formatField")) return problem("当前表格不支持修改列格式。", "display")
        if (prior.dictionary?.length) return problem("这列已有值映射，不能同时修改显示格式。", "display")
        if (!supportsColumnFormat(query, { field: operation.field, ...operation.display })) {
            return problem("列显示格式与统计口径不匹配。", "display", "format")
        }
        // A format is a complete unit. Do not inherit an old scale or currency.
        const { format: _f, currency: _c, precision: _p, scale: _s, timeZone: _z, ...rest } = prior
        columns[index < 0 ? columns.length : index] = { ...rest, ...operation.display }
    } else {
        if (!supportsEdit(component, "columns")) return problem("当前表格不支持修改列宽。", "width")
        columns[index < 0 ? columns.length : index] = { ...prior, width: operation.width }
    }
}

function editExistingComponent(draft: WorkspaceDocument,
    operation: Exclude<StructureOperation, { type: "component.add" | "query.add" | "query.replace" }>,
    removed: Set<string>, released: Set<string>, replaced: ReadonlySet<string>) {
    const { components } = draft
    const index = components.findIndex((item) => item.id === operation.componentId)
    const component = components[index]
    if (!component) return problem("在本次可编辑范围内找不到目标组件，请重新选择组件。", "componentId")
    const replace = component.type !== "placeholder" && replaced.has(component.queryId)
    switch (operation.type) {
        case "table.columns":
            return mergeColumns(draft, component, operation.columns, replace, operation.clearDictionaryColors)
        case "column.width":
        case "column.format":
            return editColumn(draft, component, operation)
        case "component.update": {
            const issue = update(draft, component, operation.changes, replace)
            return issue && problem(issue.reason, "changes", ...issue.path)
        }
        case "component.remove":
            if (!supportsEdit(component, "remove")) return problem("当前组件不支持单独移除。", "componentId")
            components.splice(index, 1)
            removed.add(component.id)
            if (component.type !== "placeholder") released.add(component.queryId)
            return
        case "layout.update":
            if (!supportsEdit(component, "resize")) return problem("当前组件不支持单独调整宽度。", "componentId")
            setComponentWidth(component, operation.width)
            return
        case "component.move": {
            if (!supportsEdit(component, "move")) return problem("当前组件不支持单独移动。", "componentId")
            const visible = components.filter((item) => item !== component && occupiesCell(item))
            const issue = insert(visible, component, operation.beforeId)
            if (issue) return issue
            components.splice(0, components.length, ...orderVisibleComponents(components, visible))
            return
        }
    }
}

function finalizeBatch(current: WorkspaceDocument, draft: WorkspaceDocument, operations: StructureOperation[],
    removed: Set<string>, released: Set<string>) {
    const { queries, components } = draft
    for (const id of withOwnedViews(current, removed)) {
        if (removed.has(id)) continue
        const index = components.findIndex(c => c.id === id)
        const item = components[index]
        if (!item || item.type === "placeholder") return rejected(problem("找不到要一并移除的关联视图，请核对组件关系。"))
        removed.add(id)
        released.add(item.queryId)
        components.splice(index, 1)
    }
    if (!components.length && !draft.apiActions?.length) return rejected(problem("移除后工作台会变为空白，请至少保留一个组件。"))
    if (hasDanglingReference(draft, removed)) return rejected(problem("其他组件或操作仍引用要移除的组件，请先解除关联。"))
    const used = new Set(components.flatMap((item) => item.type === "placeholder" ? [] : [item.queryId]))
    const unused = operations.findIndex(op => (op.type === "query.add" || op.type === "query.replace") && !used.has(op.query.id))
    if (unused >= 0) return rejected(problem("没有组件使用这项查询，请绑定到组件或取消这项查询变更。", "query"), unused)
    draft.queries = queries.filter((item) => used.has(item.id) || !released.has(item.id))
    if (!draft.queries.length && !draft.apiActions?.length) return rejected(problem("移除后没有可用的数据查询，请保留至少一个绑定查询的组件。"))
    return { document: draft }
}

/** Replay a structural batch without modifying its inputs. Final schema and data bindings are checked by checkDraft. */
export function applyStructure(current: WorkspaceDocument, operations: StructureOperation[]) {
    const draft = structuredClone(current)
    const { queries } = draft
    const replaced = new Set<string>()
    const removed = new Set<string>()
    const released = new Set<string>()
    // Nested column rules and controls in the resulting draft must not alias their replay evidence.
    const batch = structuredClone(operations)
    // Projection replacements are atomic with explicitly submitted component bindings.
    for (const [position, operation] of batch.entries()) {
        if (operation.type === "query.replace") {
            const { id, datasourceId } = operation.query
            const index = current.queries.findIndex(q => q.id === id && q.datasourceId === datasourceId)
            if (index === -1) return rejected(problem("替换查询必须使用原查询的标识和数据源。", "query"), position)
            if (replaced.has(id)) return rejected(problem("同一项查询只能替换一次，请合并修改。", "query"), position)
            replaced.add(id)
            queries[index] = operation.query
        }
    }
    for (const [position, operation] of batch.entries()) {
        if (operation.type === "query.replace") continue
        if (operation.type === "query.add") {
            if (queries.some((query) => query.id === operation.query.id)) {
                return rejected(problem("新查询的标识已被使用，请为新查询分配独立标识。", "query", "id"), position)
            }
            queries.push(operation.query)
            continue
        }
        const issue = operation.type === "component.add" ? addComponent(current, draft, operation, removed)
            : editExistingComponent(draft, operation, removed, released, replaced)
        if (issue) return rejected(issue, position)
    }
    return finalizeBatch(current, draft, operations, removed, released)
}
