import { ServiceError } from "../../errors.js"
import { getWorkspaceComponentBinding, validateWorkspaceComponentBinding } from "../runtime-validation.js"
import type { WorkspaceBindingSources } from "../runtime-validation.js"
import type { WorkspaceDocument } from "../../../shared/schemas/workspace.js"
import { editRestriction, supportsEdit, updateProperties, type EditCapability } from "../../../shared/schemas/workspace-blocks/capabilities.js"
import { chartTypeIssue } from "../../../shared/schemas/workspace-blocks/chart.js"
import type { EditPlan } from "./schemas/edit-plan.js"

function clarify(text: string) {
    return { kind: "question" as const, text, options: [] }
}

const checked = new Set<string>(["time", "analysis", "columns", "countFilters", "period", "series", "recordView",
    "form", "pageFilters", "controls", "appearance"] satisfies EditCapability[])

function checkedAspect(aspect: string): aspect is EditCapability {
    return checked.has(aspect)
}

function viewConflict(item: WorkspaceDocument["components"][number],
    action: EditPlan["actions"][number], actions: EditPlan["actions"]) {
    if (action.kind === "changeView" && action.title && actions.some((a) =>
        a.kind === "rename" && a.targetId === item.id && a.title !== action.title)) {
        return clarify("这张图有两个不同的标题，请确认要使用哪个。")
    }
    if ((action.kind === "changeView" || action.kind === "addView") && item.type === "chart") {
        const adjustingData = action.kind === "changeView" && actions.some((a) =>
            a.kind === "update" && (a.aspect === "series" || a.aspect === "analysis") && a.targetId === item.id)
        const issue = chartTypeIssue({ ...item, chartType: action.chartType })
        if (issue && !adjustingData) return clarify(issue + "请确认要保留的指标和分组。")
    }
}

export function preflightEdit(document: WorkspaceDocument, { actions }: EditPlan) {
    const writes = new Set<string>()
    for (const [index, action] of actions.entries()) {
        const issue = (text: string, code = "edit_constraint", field?: string) => ({
            ...clarify(text), validation: [{ path: ["actions", index, ...(field ? [field] : [])], reason: text, code }],
        })
        if (action.kind === "recordEdit" && actions.length !== 1) return issue("局部展示修改请单独提交。")
        if (action.kind === "clarify") return clarify(action.question)
        if (action.kind === "unsupported") {
            return { kind: "text" as const, refs: [], text: "本次未修改工作台。" + action.reason }
        }
        if (action.kind === "add" && action.count && action.count !== action.outputs.length) {
            return issue("count 与 outputs 的长度必须一致。", "output_count", "count")
        }
        if (!("targetId" in action) || !action.targetId) continue
        const item = document.components.find((item) => item.id === action.targetId)
        if (!item) return issue("目标不可用，请使用工作台目录中的组件编号。", "unknown_target", "targetId")
        if (action.kind === "update" && checkedAspect(action.aspect)) {
            const reason = editRestriction(item, action.aspect, document)
            if (reason === "api") return issue("当前组件展示接口返回的数据。请在接口提供的参数或返回字段中选择，或调整接口配置。")
            if (reason === "timeAxis") return issue("这张图没有按时间分组的横轴。请指定要用于统计的日期字段。")
            if (reason === "script") return issue("图表已绑定显示脚本，无法同时添加统计分析。")
            if (reason) return issue("所选组件没有这项设置，请确认需要调整的目标。")
        }
        if ((action.kind === "addView" || action.kind === "addRowDetail" || action.kind === "changeView" || action.kind === "remove" ||
            action.kind === "resize" || action.kind === "formatField") && !supportsEdit(item, action.kind, document)) {
            if (action.kind === "addRowDetail" && item.type === "table" && !item.rowsFrom && !item.form?.standalone &&
                document.queries.some(q => q.id === item.queryId && !q.api && !q.identity)) {
                return issue("行详情需要表格查询返回已授权的单列主键。当前查询没有可用主键。", "missing_row_identity")
            }
            return issue("所选组件不支持该操作，请确认要调整的目标。")
        }
        const conflict = viewConflict(item, action, actions)
        if (conflict) return issue(conflict.text, "view_conflict")
        if (action.kind === "addView" || action.kind === "copy") continue
        if (action.kind === "update" && action.aspect !== "query" && action.aspect !== "binding" && !updateProperties(item, action.aspect).length &&
            actions.some(a => a !== action && a.kind === "update" && a.targetId === item.id)) {
            return issue("需要更改查询或绑定，请先确认新的字段和数据范围。")
        }
        const slot = action.kind === "formatField"
            ? [action.kind, action.role, action.role === "column" || action.role === "series" ? action.field : null]
            : action.kind === "columnWidth" ? [action.kind, action.field]
                : action.kind === "update"
                    ? [action.kind, action.aspect] : [action.kind]
        const key = JSON.stringify([item.id, ...slot])
        if (writes.has(key)) return issue("同一属性出现重复操作，请合并后提交。", "duplicate_change")
        writes.add(key)
    }
}

export function checkScatterBindings(original: WorkspaceDocument, plan: EditPlan, bindings: WorkspaceBindingSources) {
    for (const action of plan.actions) {
        if ((action.kind !== "addView" && action.kind !== "changeView") || action.chartType !== "scatter") continue
        const binding = getWorkspaceComponentBinding(original, action.targetId)
        if (binding.component.type !== "chart") continue
        try {
            validateWorkspaceComponentBinding({ ...binding, component: { ...binding.component, chartType: "scatter" } }, bindings)
        } catch (error) {
            if (!(error instanceof ServiceError) || error.reason !== "workspace_invalid_chart_binding") throw error
            return { kind: "question" as const, text: "散点图需要两个数值字段。请指定横轴和纵轴分别使用哪个数值字段。", options: [] }
        }
    }
}

export function checkDetailBinding(document: WorkspaceDocument, tableId: string, bindings: WorkspaceBindingSources) {
    const detail = document.components.find(c =>
        c.type === "detail" && "rowFrom" in c && c.rowFrom?.componentId === tableId)
    if (!detail) return { kind: "question" as const, text: "请确认需要查看详情的表格。", options: [] }
    try {
        validateWorkspaceComponentBinding(getWorkspaceComponentBinding(document, detail.id), bindings)
    } catch (error) {
        if (!(error instanceof ServiceError)) throw error
        return { kind: "question" as const, text: "这张表的行详情需要可筛选的文本或整数单列主键。请确认字段权限和查询条件。", options: [] }
    }
}

// A component's capabilities constrain an action. Its title is opaque user data.
export function planConflict(document: WorkspaceDocument | null | undefined, { actions }: EditPlan) {
    if (!document) return
    for (const action of actions) {
        if (action.kind !== "update" || action.aspect !== "analysis") continue
        const item = document.components.find(c => c.id === action.targetId)
        if (item && item.type !== "chart") return { reason: "chart_analysis_only", targetId: item.id }
    }
}
