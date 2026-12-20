import { ServiceError } from "../errors.js"
import { getWorkspaceComponentBinding, validateWorkspaceComponentBinding } from "../workspaces/runtime-validation.js"
import type { GenerationScope } from "./generation-sources.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { editRestriction, supportsEdit, updateProperties, type EditCapability } from "../../shared/schemas/workspace-blocks/capabilities.js"
import { chartTypeIssue } from "../../shared/schemas/workspace-blocks/chart.js"
import type { EditPlan } from "./schemas/edit-plan.js"
import { sameChartData } from "./chart-config.js"

function clarify(text: string) {
    return { kind: "question" as const, text, options: [] }
}

const checked = new Set<string>(["time", "analysis", "columns", "countFilters", "period", "series", "recordView",
    "form", "pageFilters", "controls", "appearance", "appendFields"] satisfies EditCapability[])

function checkedAspect(aspect: string): aspect is EditCapability {
    return checked.has(aspect)
}

function viewConflict(document: WorkspaceDocument, item: WorkspaceDocument["components"][number],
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
    if (action.kind === "changeView" && item.type === "chart" && action.chartType !== item.chartType) {
        // Resolve competing goals against the original bindings, independent of action order.
        const peers = document.components.filter((other) => sameChartData(item, other))
        if (actions.some((a) => a.kind === "addView" &&
            (a.chartType === action.chartType || a.chartType === item.chartType) && peers.some((peer) => peer.id === a.targetId))) {
            return clarify("这组数据同时要求新增和替换图表。请确认是保留两种图形，还是只切换原图？")
        }
        if (peers.some((peer) => peer.type === "chart" && peer.chartType === action.chartType &&
            !actions.some((a) => (a.kind === "remove" || (a.kind === "changeView" && a.chartType !== peer.chartType)) &&
                a.targetId === peer.id))) {
            return clarify("这组数据已有目标图形。要保留现有两张图，还是只保留目标图形？")
        }
    }
}

export function preflightEdit(document: WorkspaceDocument, { actions }: EditPlan) {
    const writes = new Set<string>()
    for (const action of actions) {
        if (action.kind === "clarify") return clarify(action.question)
        if (action.kind === "unsupported") {
            return { kind: "text" as const, refs: [], text: "本次未修改工作台。" + action.reason }
        }
        if (action.kind === "add" && action.count && action.count !== action.outputs.length) {
            return clarify("新增的组件数量与类型不一致，请确认要添加的统计项。")
        }
        if (!("targetId" in action) || !action.targetId) continue
        const item = document.components.find((item) => item.id === action.targetId)
        if (!item) return clarify("找不到要调整的组件，请确认当前工作台中的名称。")
        if (action.kind === "update" && checkedAspect(action.aspect)) {
            const reason = editRestriction(item, action.aspect, document)
            if (reason === "api") return clarify("当前组件展示接口返回的数据。请在接口提供的参数或返回字段中选择，或调整接口配置。")
            if (reason === "timeAxis") return clarify("这张图没有按时间分组的横轴。请指定要用于统计的日期字段。")
            if (reason === "script") return clarify("图表已绑定显示脚本，无法同时添加统计分析。")
            if (reason) return clarify("所选组件没有这项设置，请确认需要调整的目标。")
        }
        if ((action.kind === "addView" || action.kind === "addRowDetail" || action.kind === "changeView" || action.kind === "remove" ||
            action.kind === "resize" || action.kind === "formatField") && !supportsEdit(item, action.kind, document)) {
            return clarify("所选组件不支持该操作，请确认要调整的目标。")
        }
        const conflict = viewConflict(document, item, action, actions)
        if (conflict) return conflict
        if (action.kind === "addView" || action.kind === "copy") continue
        if (action.kind === "update" && !updateProperties(item, action.aspect).length &&
            actions.some(a => a !== action && a.kind === "update" && a.targetId === item.id)) {
            return clarify("需要更改查询或绑定，请先确认新的字段和数据范围。")
        }
        const slot = action.kind === "formatField"
            ? [action.kind, action.role, action.role === "column" || action.role === "series" ? action.field : null]
            : action.kind === "columnWidth" ? [action.kind, action.field]
                : action.kind === "update"
                    ? [action.kind, action.aspect] : [action.kind]
        const key = JSON.stringify([item.id, ...slot])
        if (writes.has(key)) return clarify("同一个组件收到了重复的调整要求。请确认最终要使用的设置。")
        writes.add(key)
    }
}

export function checkScatterBindings(original: WorkspaceDocument, plan: EditPlan, bindings: GenerationScope["bindings"]) {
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

export function checkDetailBinding(document: WorkspaceDocument, tableId: string, bindings: GenerationScope["bindings"]) {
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

// Give the planner one opportunity to resolve contradictory roles before compiling an edit.
export function planConflict(document: WorkspaceDocument | null | undefined, { actions }: EditPlan) {
    if (!document) return
    for (const action of actions) {
        if (action.kind !== "update" && action.kind !== "rename") continue
        const item = document.components.find(c => c.id === action.targetId)
        if (!item) continue
        if (action.kind === "update" && action.aspect === "analysis" && item.type !== "chart") {
            return { reason: "chart_analysis_only", targetId: item.id, aspect: item.type === "table" ? "recordView" : "presentation" }
        }
        if (action.kind === "rename" && item.type === "table" && (
            actions.some(a => a.kind === "update" && a.aspect === "recordView" && a.targetId === item.id) ||
            item.recordView && document.queries.find(q => q.id === item.queryId)?.fields.includes(action.title)
        )) return { reason: "record_title", targetId: item.id, aspect: "recordView" }
    }
}
