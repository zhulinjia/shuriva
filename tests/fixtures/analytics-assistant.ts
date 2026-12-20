import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { finishDraft, toolCall, type MockContext } from "./assistant-input.js"

type Input = MockContext & { insertion?: unknown; reuse?: { tool: string }; instruction: string; goal?: string; sources: { id: string; name: string }[] }

// Test double only. Exercise the public tool loop with the actual redacted document from the previous turn.
export function analyticsStep(context: Input) {
    const { instruction, results } = context
    const source = context.sources.find(({ name }) => name === "充值验收库")
    if (source && instruction === "今天、昨天、最近7天、最近30天的成功支付订单统计") {
        const target = { sourceId: source.id, tableName: "payments" }
        if (!results.length) return { kind: "finish", blocks: [{ kind: "question", text: "用什么表？用什么时间？统计什么？" }] }
        if (results.at(-1)?.tool === "list_datasets") return toolCall("describe_dataset", target)
        return toolCall("query_dataset", { ...target, mode: "count", title: "成功支付订单统计",
            filters: [{ field: "state", operator: "eq", value: "PAID" }],
            periods: { field: "paid_at", ranges: [
                { type: "calendar", unit: "day" }, { type: "calendar", unit: "day", offset: -1 },
                { type: "rolling", unit: "day", count: 7 }, { type: "rolling", unit: "day", count: 30 },
            ] } })
    }
    if (source && instruction === "从这张累计名单点开流水") {
        if (!results.length) return toolCall("describe_workspace", {})
        return { kind: "finish", blocks: [{ kind: "text", refs: [results[0]!.ref],
            text: "这张名单按会员汇总，无法从聚合结果直接下钻。是否保留当前名单，另建基于会员原表的联动列表？" }] }
    }
    const confirmed = context.goal === "有哪些充值的人" && instruction === "成功状态是 PAID"
    const goal = "在上方增加会员累计充值金额、充值笔数，再增加每日充值趋势图"
    const all = "全部记录都算充值，金额按原值/分展示"
    if (source && context.insertion && instruction === "核对统计方式") {
        if (!results.length) return toolCall("describe_dataset", { sourceId: source.id, tableName: "payments" })
        return { kind: "finish", blocks: [{ kind: "text", refs: [results[0]!.ref], text: "金额按什么单位显示？" }] }
    }
    if (source && context.insertion && instruction === "单位为分") {
        return { kind: "finish", blocks: [{ kind: "question", text: "统计范围是什么？", options: [{ label: "所有记录" }] }] }
    }
    if (source && context.insertion && instruction === "所有记录") {
        if (!results.length) return toolCall("describe_dataset", { sourceId: source.id, tableName: "payments" })
        return { kind: "finish", blocks: [{ kind: "evidence", ref: results[0]!.ref }] }
    }
    if (source && context.insertion && instruction === goal) {
        return { kind: "finish", blocks: [{ kind: "question", text: "请确认统计范围和金额单位", options: [{ label: all }] }] }
    }
    const statistics = instruction === goal || (context.goal === goal && instruction === all)
    const edit = statistics || ["只看累计充值超过 1000 元的人", "再加一个每日充值金额趋势图", "把每日充值金额改为柱状图"].includes(instruction)
    if (!source || !(edit || confirmed || ["查下数据表结构", "有哪些充值的人", "有哪些等待充值的人"].includes(instruction))) return
    if (JSON.stringify(context).includes("member-only-")) throw new Error("Unexpected row data in model input")
    const last = results.at(-1)
    if (last?.tool === "propose_workspace") return finishDraft(last.ref)
    if (edit && !last) return toolCall("describe_workspace", {})
    // Ask twice for both reads. Reuse must not spend a tool slot or drop the edit.
    if (statistics && context.reuse?.tool !== last?.tool) {
        if (last?.tool === "describe_workspace") return toolCall("describe_workspace", {})
        if (last?.tool === "describe_dataset") return toolCall("describe_dataset", { sourceId: source.id, tableName: "payments" })
    }
    if (last?.tool !== "describe_dataset") return toolCall("describe_dataset", { sourceId: source.id, tableName: "payments" })
    if (instruction === "查下数据表结构") return { kind: "finish", blocks: [{ kind: "evidence", ref: last.ref }] }
    const state = instruction === "有哪些等待充值的人" ? "WAITING"
        : confirmed || JSON.stringify(last.data).includes("PAID") ? "PAID" : "UNVERIFIED_GUESS"
    const base = { datasourceId: source.id, table: "payments",
        filters: instruction === all ? [] : [{ field: "state", operator: "eq" as const, value: state }], offset: 0 }
    const candidate: WorkspaceDocument = edit ? structuredClone(results[0]?.data) as WorkspaceDocument : {
        title: "充值分析", description: "", version: 2,
        queries: [{ ...base, id: "members", fields: ["user_id", "total"], groupBy: ["user_id"],
            aggregates: [{ fn: "sum", field: "amount", as: "total" }], orderBy: { field: "user_id", direction: "asc" }, limit: 2 }],
        components: [{ type: "table", id: "people", title: "充值用户", queryId: "members" }],
    }
    if (candidate.version !== 2) throw new Error("Expected active v2 result")
    if (statistics) {
        const beforeId = candidate.components[0]?.id
        if (context.insertion && beforeId) throw new Error("Unexpected access to original workspace")
        const components = [
            { id: "amount", type: "metric", field: "total", title: "累计充值金额", queryId: "summary" },
            { id: "payments", type: "metric", field: "times", title: "充值笔数", queryId: "summary" },
            { id: "trend", type: "chart", chartType: "line", xField: "paid_day", yField: "daily_total",
                title: "每日充值趋势", queryId: "daily" },
        ]
        const operations = [
            { type: "query.add", query: { ...base, id: "summary", fields: ["total", "times"], limit: 1,
                aggregates: [{ fn: "sum", field: "amount", as: "total" }, { fn: "count", field: "user_id", as: "times" }] } },
            { type: "query.add", query: { ...base, id: "daily", fields: ["paid_day", "daily_total"], limit: 100,
                timeBucket: { unit: "day", field: "paid_at", as: "paid_day" }, groupBy: ["paid_day"],
                aggregates: [{ fn: "sum", field: "amount", as: "daily_total" }], orderBy: { field: "paid_day", direction: "asc" } } },
            ...components.map((component) => ({ type: "component.add", component, beforeId })),
            { type: "layout.update", componentId: "amount", width: "half" },
            { type: "layout.update", componentId: "payments", width: "half" },
        ]
        return toolCall("propose_workspace", { mode: "operations", candidate: { operations, ...(context.insertion ? { placement: "start" } : {}) }, presentation: "live" })
    }
    if (instruction === "只看累计充值超过 1000 元的人") {
        candidate.queries[0]!.having = [{ field: "total", operator: "gt", value: 1000 }]
    }
    if (instruction === "再加一个每日充值金额趋势图") {
        candidate.queries.push({ ...base, id: "daily", fields: ["paid_day", "daily_total"], limit: 100,
            timeBucket: { unit: "day", field: "paid_at", as: "paid_day" }, groupBy: ["paid_day"],
            aggregates: [{ fn: "sum", field: "amount", as: "daily_total" }], orderBy: { field: "paid_day", direction: "asc" } })
        candidate.components.push({ id: "trend", type: "chart", chartType: "line", xField: "paid_day", yField: "daily_total",
            title: "每日充值金额（全部成功交易）", queryId: "daily" })
    }
    if (instruction === "把每日充值金额改为柱状图") {
        const chart = candidate.components.find(({ type }) => type === "chart")
        if (chart?.type !== "chart") throw new Error("Expected a chart in the active result")
        chart.chartType = "bar"
    }
    return toolCall("propose_workspace", { mode: edit ? "replace" : "create", candidate, presentation: "live" })
}
