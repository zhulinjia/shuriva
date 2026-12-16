import { chartLinkTargets, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { supportsEdit, updateProperties } from "../../shared/schemas/workspace-blocks/capabilities.js"
import { chartTypeIssue } from "../../shared/schemas/workspace-blocks/chart.js"
import type { EditPlan } from "./schemas/edit-plan.js"
import { sameChartData } from "./chart-config.js"

function clarify(text: string) {
    return { kind: "question" as const, text, options: [] }
}

export function preflightEdit(document: Extract<WorkspaceDocument, { version: 2 }>, { actions }: EditPlan) {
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
        if (action.kind === "update" && action.aspect === "time" &&
            !supportsEdit(item, "time", document)) {
            return clarify("这张图没有按时间分组的横轴。请指定要用于统计的日期字段。")
        }
        if (action.kind === "update" && action.aspect === "analysis" &&
            !supportsEdit(item, "analysis", document)) {
            return clarify("分析需要未绑定显示脚本的单指标图表。请确认要分析的图表。")
        }
        if (action.kind === "update" && action.aspect === "links" &&
            (item.type !== "chart" || !supportsEdit(item, "links", document) || (!chartLinkTargets(document, item).length &&
                !actions.some((a) => a.kind === "add" || a.kind === "addView")))) {
            return clarify("请指定按一个维度分组的图表和同库同表的表格、图表或指标卡。联动不能跨来源或串联。")
        }
        if (action.kind === "update" && (action.aspect === "columns" || action.aspect === "countFilters" || action.aspect === "series" ||
            action.aspect === "recordView" || action.aspect === "form" || action.aspect === "pageFilters" || action.aspect === "controls" || action.aspect === "appearance" || action.aspect === "appendFields") && !supportsEdit(item, action.aspect, document)) {
            return clarify("所选组件没有这项设置，请确认需要调整的目标。")
        }
        if ((action.kind === "addView" || action.kind === "addRowDetail" || action.kind === "changeView" || action.kind === "remove" ||
            action.kind === "resize" || action.kind === "formatField") && !supportsEdit(item, action.kind, document)) {
            return clarify("所选组件不支持该操作，请确认要调整的目标。")
        }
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
