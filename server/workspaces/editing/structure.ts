import { renameChartSeries } from "./chart-series.js"
import { isDeepStrictEqual } from "node:util"
import { withOwnedViews } from "../../../shared/workspace-subviews.js"
import { allowsPatch, supportsEdit } from "../../../shared/schemas/workspace-blocks/capabilities.js"
import type { LayoutConstraint, WorkspaceDocument, WorkspaceTableColumn } from "../../../shared/schemas/workspace.js"
import { statisticFields } from "../../../shared/schemas/workspace-blocks/statistic-labels.js"
import { applyLayout, findNode, findParent, layoutDiagnosis, LayoutOperationError, layoutRoot, nodeId, occupiesCell, syncLayout } from "../../../shared/workspace-layout.js"
import type { LayoutNode, LayoutOperation } from "../../../shared/schemas/workspace-blocks/layout.js"
import { patchChart } from "./chart-update.js"
import { editRecordLayout } from "./record-edit.js"
import type { StructureOperation } from "./schemas/operations.js"

type Component = WorkspaceDocument["components"][number]

// Only fixed messages and operation paths may leave the replay boundary.
function problem(reason: string, ...path: (string | number)[]) {
    return { reason, path }
}

function rejected(issue: ReturnType<typeof problem> & { layout?: LayoutConstraint }, index?: number) {
    const prefix = index === undefined ? ["operations"] : ["operations", index]
    return { issue: { reason: issue.reason, path: [...prefix, ...issue.path], ...(issue.layout && { layout: issue.layout }) } }
}

function mergeColumns(draft: WorkspaceDocument, component: Component, patches: WorkspaceTableColumn[], replace: boolean) {
    if (component.type !== "table" || !supportsEdit(component, "columns", draft)) return problem("当前组件不支持修改表格列。", "columns")
    const query = draft.queries.find(item => item.id === component.queryId)
    if (!query) return problem("找不到表格绑定的查询，请先检查数据绑定。", "columns")
    const columns = new Map(replace ? [] : component.columns?.map(column => [column.field, column]))
    for (const [index, patch] of patches.entries()) {
        if (!query.fields.includes(patch.field)) return problem("要修改的列不在表格查询结果中，请选择已有列。", "columns", index, "field")
        const current = columns.get(patch.field)
        columns.set(patch.field, { ...current, ...patch })
    }
    component.columns = [...columns.values()]
}

export function patchTableColumns(draft: WorkspaceDocument, component: Component, patches: WorkspaceTableColumn[]) {
    return !mergeColumns(draft, component, patches, false)
}

// Replacement changes one node in place. Only a path crossing that exact
// position belongs to the submission, even when the new node has a new ID.
function replacementPath(root: LayoutNode, target: string, path: LayoutConstraint["relatedPath"]) {
    if (path?.[0] !== "layout") return
    let node: LayoutNode | undefined = root
    for (let i = 1; node; i += 2) {
        if (nodeId(node) === target) return ["layout" as const, ...path.slice(i)]
        const index = path[i + 1]
        if (node.type === "component" || path[i] !== "children" || typeof index !== "number") return
        node = node.children[index]
    }
}

function editLayout(draft: WorkspaceDocument, operation: LayoutOperation) {
    const root = layoutRoot(draft)
    try {
        const next = applyLayout(root, operation)
        if (operation.type === "layout.replace") {
            const issue = layoutDiagnosis({ layout: next, components: draft.components })
            if (issue) {
                const { kind, relatedPath } = issue.layout
                const path = replacementPath(root, operation.nodeId, issue.path)
                const related = replacementPath(root, operation.nodeId, relatedPath)
                if (path) return { reason: issue.message, path, layout: { kind, ...(related && { relatedPath: related }) } }
                if (kind === "id_conflict" && related) return { reason: issue.message, path: related, layout: { kind } }
                return problem(issue.message)
            }
        }
        if (!isDeepStrictEqual(root, next)) draft.layout = next
    } catch (error) {
        if (error instanceof LayoutOperationError) return { reason: error.message, path: error.path, layout: error.layout }
        return problem("无法应用布局，请核对节点和父容器。")
    }
}

function insert(draft: WorkspaceDocument, operation: Extract<StructureOperation, { type: "component.add" }>) {
    const { component, beforeId, parentId, tab } = operation
    const { components, layout } = draft
    if (!layout && !parentId && !tab) {
        const index = beforeId === undefined ? components.length : components.findIndex(item => item.id === beforeId && occupiesCell(item))
        if (index < 0) return problem("无法定位插入位置，请选择另一个独立组件作为参照。", "beforeId")
        components.splice(index, 0, component)
        return
    }
    if (layout && findNode(layout, component.id)) return problem("新组件的标识与布局节点重复。", "component", "id")
    const root = layoutRoot(draft)
    const parent = parentId ?? (beforeId ? findParent(root, beforeId)?.id : root.id)
    if (!parent || beforeId === component.id) return problem("无法定位插入位置，请核对参照节点。", "beforeId")
    components.push(component)
    if (!occupiesCell(component)) return
    // Attach the new leaf once, then apply the same parent, anchor and tab
    // rules as an ordinary move. Never reorder an explicitly laid-out catalog.
    root.children.push({ type: "component", componentId: component.id })
    draft.layout = root
    return editLayout(draft, { type: "layout.move", nodeId: component.id, parentId: parent, beforeId,
        tab: tab ?? (beforeId ? findNode(root, beforeId)?.tab : undefined) })
}

function update(draft: WorkspaceDocument, component: Component, changes: Extract<StructureOperation, { type: "component.update" }>["changes"], replace = false) {
    const { recordEdit, ...patch } = changes
    if (!allowsPatch(component, patch)) return problem("当前组件不支持这项设置，请核对组件类型和可修改的属性。")
    const { fieldLabels, time, series, splitBy, appearance, analysis, kpi, columns, controls, ...attributes } = patch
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
    if (recordEdit) {
        if (component.type !== "table" || !supportsEdit(component, "recordView", draft) || replace) {
            return problem("局部展示调整需要保留原表格查询。", "recordEdit")
        }
        const issue = editRecordLayout(draft, component, recordEdit)
        if (issue) return problem(issue, "recordEdit")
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
            if (component.type !== "chart" || !renameChartSeries(component, entry)) merged.set(entry.field, entry)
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
            component.pageFilters || component.layout || operation.beforeId || operation.parentId || operation.tab) {
            return problem("行详情必须使用所属表格的查询，不能单独设置位置、布局或筛选。", "component", "rowFrom")
        }
    }
    return insert(draft, operation)
}

function editExistingComponent(draft: WorkspaceDocument,
    operation: Exclude<StructureOperation, { type: "component.add" | "query.add" | "query.replace" } | LayoutOperation>,
    removed: Set<string>, released: Set<string>, replaced: ReadonlySet<string>) {
    const { components } = draft
    const index = components.findIndex((item) => item.id === operation.componentId)
    const component = components[index]
    if (!component) return problem("在本次可编辑范围内找不到目标组件，请重新选择组件。", "componentId")
    const replace = component.type !== "placeholder" && replaced.has(component.queryId)
    switch (operation.type) {
        case "component.update": {
            const issue = update(draft, component, operation.changes, replace)
            return issue && problem(issue.reason, "changes", ...issue.path)
        }
        case "component.remove":
            if (!supportsEdit(component, "remove")) return problem("当前组件不支持单独移除。", "componentId")
            components.splice(index, 1)
            syncLayout(draft)
            removed.add(component.id)
            if (component.type !== "placeholder") released.add(component.queryId)
            return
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
    const invalid = layoutDiagnosis(draft)
    if (invalid) {
        // Patches may temporarily break a tab group that a later operation
        // repairs. Attribute a final error only to a unique layout change.
        const edits = operations.filter(op => "nodeId" in op || op.type === "component.add" || op.type === "component.remove")
        const edit = edits[0]
        const key = invalid.path.at(-1)
        if (edits.length === 1 && edit && (key === "filtersBeforeId" || key === "tab")) {
            const layout = { kind: invalid.layout.kind }
            if (edit.type === "layout.patch" && Object.hasOwn(edit.changes, key))
                return rejected({ ...problem(invalid.message, "changes", key), layout }, operations.indexOf(edit))
            if ((edit.type === "layout.move" || edit.type === "component.add") && key === "tab" && edit.tab !== undefined)
                return rejected({ ...problem(invalid.message, "tab"), layout }, operations.indexOf(edit))
        }
        return rejected(problem(invalid.message))
    }
    const used = new Set(components.flatMap((item) => item.type === "placeholder" ? [] : [item.queryId]))
    const unused = operations.findIndex(op => (op.type === "query.add" || op.type === "query.replace") && !used.has(op.query.id))
    if (unused >= 0) return rejected(problem("没有组件使用这项查询，请绑定到组件或取消这项查询变更。", "query"), unused)
    draft.queries = queries.filter((item) => used.has(item.id) || !released.has(item.id))
    if (!draft.queries.length && !draft.apiActions?.length) return rejected(problem("移除后没有可用的数据查询，请保留至少一个绑定查询的组件。"))
    // A batch that cancels its own changes must not create a version only
    // for materializing the unconfigured document's default layout.
    if (!current.layout && draft.layout && isDeepStrictEqual(draft.layout, layoutRoot({ components }))) delete draft.layout
    return { document: draft }
}

/** Replay a structural batch without modifying its inputs. Final schema and data bindings are checked by checkDraft. */
export function applyStructure(current: WorkspaceDocument, operations: StructureOperation[], placement?: "start" | "end") {
    const draft = structuredClone(current)
    const { queries } = draft
    const replaced = new Set<string>()
    const removed = new Set<string>()
    const released = new Set<string>()
    const existing = placement && layoutRoot(current)
    // Nested controls in the resulting draft must not alias their replay evidence.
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
        if (existing && operation.type === "component.add" && occupiesCell(operation.component)) {
            if (operation.beforeId && findNode(existing, operation.beforeId) ||
                operation.parentId && findNode(existing, operation.parentId)) {
                return rejected(problem("新增位置与参照组件冲突，请只指定一种位置。", "beforeId"), position)
            }
            if (!operation.beforeId && !operation.parentId && placement === "start") {
                operation.beforeId = layoutRoot(draft).children.map(nodeId).find(id => findNode(existing, id))
            }
        }
        const issue = operation.type === "component.add" ? addComponent(current, draft, operation, removed)
            : "nodeId" in operation ? editLayout(draft, operation)
            : editExistingComponent(draft, operation, removed, released, replaced)
        if (issue) return rejected(issue, position)
    }
    return finalizeBatch(current, draft, operations, removed, released)
}
