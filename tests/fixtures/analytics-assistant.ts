import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { finishDraft, toolCall, type MockContext } from "./assistant-input.js"

type Input = MockContext & { insertion?: unknown; reuse?: { tool: string }; instruction: string; dialogue?: { user?: string }[]; sources: { id: string; name: string }[] }

// Test double only. Exercise the public tool loop with the actual redacted document from the previous turn.
export function analyticsStep(context: Input) {
    const { instruction, results } = context
    const source = context.sources.find(({ name }) => name === "充值验收库")
    if (source && instruction === "今天、昨天、最近7天、最近30天的成功支付订单统计") {
        const target = { sourceId: source.id, tableName: "payments" }
        if (!results.length) return toolCall("list_datasets", { sourceId: source.id })
        if (results.at(-1)?.tool === "list_datasets") return toolCall("describe_dataset", target)
        if (results.at(-1)?.tool === "propose_workspace") return finishDraft(results.at(-1)!.ref)
        const ranges = [
            { type: "calendar", unit: "day" }, { type: "calendar", unit: "day", offset: -1 },
            { type: "rolling", unit: "day", count: 7 }, { type: "rolling", unit: "day", count: 30 },
        ]
        return toolCall("propose_workspace", { create: {
            title: "成功支付订单统计",
            queries: [{ datasourceId: source.id, id: "paid", sql: "SELECT paid_at FROM payments WHERE state = :state", parameters: { state: "PAID" } }],
            components: ranges.map((range, i) => ({ id: "count" + i, title: ["今天", "昨天", "最近7天", "最近30天"][i],
                type: "count", queryId: "paid", period: { field: "paid_at", range } })),
        } })
    }
    if (source && instruction === "从这张累计名单点开流水") {
        if (!results.length) return toolCall("describe_workspace", {})
        return { kind: "finish", blocks: [{ kind: "explanation", refs: [results[0]!.ref],
            text: "这张名单按会员汇总，无法从聚合结果直接下钻。是否保留当前名单，另建基于会员原表的联动列表？" }] }
    }
    const confirmed = context.dialogue?.some(t => t.user === "有哪些充值的人") && instruction === "成功状态是 PAID"
    const goal = "在上方增加会员累计充值金额、充值笔数，再增加每日充值趋势图"
    const all = "全部记录都算充值，金额按原值/分展示"
    if (source && context.insertion && (instruction === "核对统计方式" || instruction === "所有记录")) {
        if (!results.length) return toolCall("describe_dataset", {
            sourceId: source.id, tableName: "payments",
        })
        if (instruction === "所有记录") return { kind: "finish", blocks: [{ kind: "evidence", ref: results[0]!.ref }] }
        return { kind: "finish", blocks: [{ kind: "text", refs: [results[0]!.ref], text: "金额按什么单位显示？" }] }
    }
    if (source && context.insertion && instruction === "单位为分") {
        return { kind: "finish", blocks: [{ kind: "question", text: "统计范围是什么？", options: [{ label: "所有记录" }] }] }
    }
    if (source && context.insertion && instruction === goal) {
        return { kind: "finish", blocks: [{ kind: "question", text: "请确认统计范围和金额单位", options: [{ label: all }] }] }
    }
    const statistics = instruction === goal || (context.dialogue?.some(t => t.user === goal) && instruction === all)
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
    if (!confirmed && instruction === "有哪些充值的人" && !JSON.stringify(last.data).includes("PAID")) {
        return { kind:"finish", blocks:[{ kind:"question", text:"用来表示充值成功的字段「state」应取什么值？", options:[] }] }
    }
    const state = instruction === "有哪些等待充值的人" ? "WAITING" : "PAID"
    const base = { datasourceId: source.id, parameters: instruction === all ? undefined : { state } }
    const condition = instruction === all ? "" : " WHERE state = :state"
    const grouped = "SELECT user_id, SUM(amount) AS total FROM payments" + condition + " GROUP BY user_id"
    const members = { ...base, id: "members", sql: grouped + " ORDER BY user_id", limit: 2 }
    const daily = { ...base, id: "daily", limit: 100,
        sql: "SELECT DATE(paid_at) AS paid_day, SUM(amount) AS daily_total FROM payments" + condition + " GROUP BY DATE(paid_at) ORDER BY paid_day",
        timeAxis: { field: "paid_at", as: "paid_day", unit: "day" } }
    if (!edit) return toolCall("propose_workspace", {
        create: { title: "充值分析", queries: [members],
            components: [{ type: "table", id: "people", title: "充值用户", queryId: "members" }] },
    })
    const current = results[0]?.data as WorkspaceDocument
    if (current.version !== 3) throw new Error("Expected active v3 result")
    const propose = (operations: object[]) =>
        toolCall("propose_workspace", { operations, ...(context.insertion ? { placement: "start" } : {}) })
    if (statistics) {
        const beforeId = current.components[0]?.id
        if (context.insertion && beforeId) throw new Error("Unexpected access to original workspace")
        const components = [
            { id: "amount", type: "metric", field: "total", title: "累计充值金额", queryId: "summary" },
            { id: "payments", type: "metric", field: "times", title: "充值笔数", queryId: "summary" },
            { id: "trend", type: "chart", chartType: "line", xField: "paid_day", yField: "daily_total",
                title: "每日充值趋势", queryId: "daily" },
        ]
        const operations = [
            { type: "query.add", query: { ...base, id: "summary", limit: 1,
                sql: "SELECT SUM(amount) AS total, COUNT(user_id) AS times FROM payments" + condition } },
            { type: "query.add", query: daily },
            ...components.map((component) => ({ type: "component.add", component, beforeId })),
            { type: "layout.replace", nodeId: "root", layout: { type: "container", id: "root", direction: "vertical", children: [
                { type: "container", id: "cards", direction: "horizontal", wrap: true,
                    children: ["amount", "payments"].map(componentId => ({ type: "component", componentId, weight: 1, basis: 280 })) },
                { type: "component", componentId: "trend" },
                ...current.components.map(c => ({ type: "component", componentId: c.id })),
            ] } },
        ]
        return propose(operations)
    }
    if (instruction === "只看累计充值超过 1000 元的人") {
        return propose([{ type: "query.replace", query: { ...members,
            sql: grouped + " HAVING SUM(amount) > :minimum ORDER BY user_id", parameters: { state, minimum: 1000 } } }])
    }
    if (instruction === "再加一个每日充值金额趋势图") {
        return propose([
            { type: "query.add", query: daily },
            { type: "component.add", component: { id: "trend", type: "chart", chartType: "line", xField: "paid_day",
                yField: "daily_total", title: "每日充值金额（全部成功交易）", queryId: "daily" } },
        ])
    }
    const chart = current.components.find(({ type }) => type === "chart")
    if (!chart) throw new Error("Expected a chart in the active result")
    return propose([{ type: "component.update", componentId: chart.id, changes: { chartType: "bar" } }])
}
