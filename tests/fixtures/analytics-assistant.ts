import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { finishDraft, toolCall, type MockContext } from "./assistant-input.js"

type Input = MockContext & { instruction: string; goal?: string; sources: { id: string; name: string }[] }

// Test double only. Exercise the public tool loop with the actual redacted document from the previous turn.
export function analyticsStep(context: Input) {
    const { instruction, results } = context
    const source = context.sources.find(({ name }) => name === "充值验收库")
    if (source && instruction === "从这张累计名单点开流水") {
        if (!results.length) return toolCall("describe_workspace", {})
        return { kind: "finish", blocks: [{ kind: "text", refs: [results[0]!.ref],
            text: "这张名单按会员汇总，无法从聚合结果直接下钻。是否保留当前名单，另建基于会员原表的联动列表？" }] }
    }
    const confirmed = context.goal === "有哪些充值的人" && instruction === "成功状态是 PAID"
    const edit = ["只看累计充值超过 1000 元的人", "再加一个每日充值金额趋势图", "把每日充值金额改为柱状图"].includes(instruction)
    if (!source || !(edit || confirmed || ["查下数据表结构", "有哪些充值的人", "有哪些等待充值的人"].includes(instruction))) return
    if (JSON.stringify(context).includes("member-only-")) throw new Error("Unexpected row data in model input")
    const last = results.at(-1)
    if (last?.tool === "propose_workspace") return finishDraft(last.ref)
    if (edit && !last) return toolCall("describe_workspace", {})
    if (last?.tool !== "describe_dataset") return toolCall("describe_dataset", { sourceId: source.id, tableName: "payments" })
    if (instruction === "查下数据表结构") return { kind: "finish", blocks: [{ kind: "evidence", ref: last.ref }] }
    const state = instruction === "有哪些等待充值的人" ? "WAITING"
        : confirmed || JSON.stringify(last.data).includes("PAID") ? "PAID" : "UNVERIFIED_GUESS"
    const base = { datasourceId: source.id, table: "payments",
        filters: [{ field: "state", operator: "eq" as const, value: state }], offset: 0 }
    const candidate: WorkspaceDocument = edit ? structuredClone(results[0]?.data) as WorkspaceDocument : {
        title: "充值分析", description: "", version: 2,
        queries: [{ ...base, id: "members", fields: ["user_id", "total"], groupBy: ["user_id"],
            aggregates: [{ fn: "sum", field: "amount", as: "total" }], orderBy: { field: "user_id", direction: "asc" }, limit: 2 }],
        components: [{ type: "table", id: "people", title: "充值用户", queryId: "members" }],
    }
    if (candidate.version !== 2) throw new Error("Expected active v2 result")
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
