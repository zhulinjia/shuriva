import assert from "node:assert/strict"
import type { TaskProgress } from "../../shared/schemas/task-progress.js"
import { toolCall, type MockContext } from "./assistant-input.js"

type Input = MockContext & {
    instruction: string
    purpose?: string
    sources: { id: string }[]
    taskProgress?: TaskProgress
}

// This local provider sees the real context and submits only proposals. The browser checks
// their validation, SQLite reads, the server-owned conversation and the saving receipt.
export function partialWorkspaceStep(context: Input) {
    assert.doesNotMatch(JSON.stringify(context), /SO-\d{2}/)
    const initial = context.instruction === "创建订单列表，支持按字段筛选，定时发送周报。"
    if (context.purpose === "edit_plan") {
        return toolCall("plan_workspace", { actions: [{ kind: "update", targetId: "list", aspect: "controls" }] })
    }
    if (!initial && !context.results.length) return toolCall("describe_workspace", {})
    const sourceId = context.sources[0]!.id
    if (!context.results.some(item => item.tool === "describe_dataset")) {
        return toolCall("describe_dataset", { sourceId, tableName: "orders" })
    }
    const list = { id: "rows", requirement: "订单列表", status: "completed", componentIds: ["list"] }
    const filter = { id: "field", requirement: "订单筛选" }
    const weekly = { id: "weekly", requirement: "发送周报" }
    if (initial) return toolCall("propose_workspace", {
        targets: [{ taskId: "rows", kind: "component", componentId: "list" }],
        mode: "create", candidate: {
            version: 2, title: "订单管理",
            queries: [{ id: "orders", datasourceId: sourceId, sql: "SELECT id, reference, status FROM orders ORDER BY id", limit: 20 }],
            components: [{ type: "table", id: "list", title: "订单列表", queryId: "orders" }],
        },
        taskProgress: { items: [
            list,
            { ...filter, status: "needs_input", reason: "还没有指定筛选字段。", suggestion: "请说明需要按哪个字段筛选。" },
            { ...weekly, status: "alternative", reason: "暂不支持定时发送。", suggestion: "可以生成一个周报视图。" },
        ] },
    })
    assert.deepEqual(context.taskProgress?.items.map(item => item.id), ["rows", "field", "weekly"])
    if (context.instruction === "还想按订单号筛选和定时提醒。") {
        return toolCall("propose_workspace", {
            targets: [{ taskId: "number", kind: "control", field: "reference", operator: "contains", componentId: "list" }],
            mode: "operations", candidate: { operations: [{
                type: "component.update", componentId: "list",
                changes: { controls: [
                    { field: "status", operator: "eq", label: "订单状态" },
                    { field: "reference", operator: "contains", label: "订单号" },
                ] },
            }] },
            taskProgress: { items: [
                { id: "number", requirement: "订单号筛选", status: "completed", componentIds: ["list"] },
                { id: "notify", requirement: "定时提醒", status: "blocked", reason: "没有定时提醒功能。", suggestion: "可以手动查看订单。" },
            ] },
        })
    }
    assert.match(context.instruction, /第 2 项.*订单状态/)
    assert.match(context.instruction, /跳过.*第 3 项/)
    return toolCall("propose_workspace", {
        targets: [{ taskId: "rows", kind: "component", componentId: "list" },
            { taskId: "field", kind: "control", field: "status", operator: "eq", componentId: "list" }],
        mode: "operations", candidate: { operations: [{
            type: "component.update", componentId: "list",
            changes: { controls: [{ field: "status", operator: "eq", label: "订单状态" }] },
        }] },
        taskProgress: { items: [
            list,
            { ...filter, status: "completed", componentIds: ["list"] },
            { ...weekly, status: "skipped" },
        ] },
    })
}
