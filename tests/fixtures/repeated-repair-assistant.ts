import assert from "node:assert/strict"
import type { TaskProgress } from "../../shared/schemas/task-progress.js"
import { toolCall, type MockContext } from "./assistant-input.js"

type Input = MockContext & {
    instruction: string
    purpose?: string
    sources: { id: string }[]
    toolCatalog?: { name: string }[]
    recovery?: { phase: string }
    taskProgress?: TaskProgress
}

export function assertRecoveryTools(tools: string[], action: "update_task_progress" | "propose_workspace", replan = false) {
    assert.ok(tools.includes(action) && tools.includes("propose_workspace"))
    assert.ok(tools.includes("update_task_progress") && tools.includes("validate_query"))
    if (replan) assert.ok(tools.includes("replan"))
    assert.ok(!tools.includes("apply_field_dictionary"))
    assert.ok(tools.includes("describe_dataset"))
}

// Keep repeating an unbindable field until the server warns about stalled
// progress. The replacement and its scope come from this provider.
export function repeatedRepairStep(context: Input) {
    assert.doesNotMatch(JSON.stringify(context), /SO-\d{2}/)
    const create = context.instruction === "创建一个订单管理工作台，可以搜索订单号，按订单状态筛选。"
    const sourceId = context.sources[0]!.id
    const list = { id: "rows", requirement: "创建订单管理工作台" }
    const search = { id: "search", requirement: "搜索订单号" }
    const status = { id: "status", requirement: "按订单状态筛选" }
    const missing = { ...search, status: "needs_input", reason: "订单号搜索未绑定到有效字段。", suggestion: "请确认订单号对应的列。" }
    const done = { status: "completed", componentIds: ["list"] }
    const filter = { field: "status", operator: "eq", label: "订单状态" }
    const number = { field: "reference", operator: "contains", label: "搜索订单号" }
    const targets = [{ taskId: "rows", kind: "component", componentId: "list" },
        { taskId: "status", kind: "control", field: "status", operator: "eq", componentId: "list" }]
    if (context.purpose === "edit_plan") {
        return toolCall("plan_workspace", { actions: [{ kind: "update", targetId: "list", aspect: "controls" }] })
    }
    if (context.recovery?.phase === "plan") {
        assert.ok(create)
        assertRecoveryTools(context.toolCatalog?.map(item => item.name) ?? [], "update_task_progress", true)
        return toolCall("update_task_progress", { items: [
            { ...list, status: "in_progress" }, missing, { ...status, status: "in_progress" },
        ] })
    }
    if (!create && !context.results.length) return toolCall("describe_workspace", {})
    if (!context.results.some(item => item.tool === "describe_dataset")) {
        return toolCall("describe_dataset", { sourceId, tableName: "orders" })
    }
    if (create) {
        const recover = context.recovery?.phase === "deliver"
        if (recover) assertRecoveryTools(context.toolCatalog?.map(item => item.name) ?? [], "propose_workspace", true)
        return toolCall("propose_workspace", {
            targets,
            mode: "create", candidate: {
                version: 2, title: "订单管理",
                queries: [{ id: "orders", datasourceId: sourceId, sql: "SELECT id, reference, status FROM orders ORDER BY id", limit: 20 }],
                components: [{ type: "table", id: "list", title: recover ? "按状态核对的订单" : "订单列表", queryId: "orders",
                    controls: recover ? [filter] : [{ ...number, field: "wrong_reference" }, filter] }],
            },
            ...(recover && { taskProgress: { items: [{ ...list, ...done }, missing, { ...status, ...done }] } }),
        })
    }
    assert.match(context.instruction, /第 2 项.*订单号对应 reference/)
    assert.equal(context.recovery, undefined)
    assert.deepEqual(context.taskProgress?.items.map(item => item.id), ["rows", "search", "status"])
    return toolCall("propose_workspace", {
        targets: [...targets, { taskId: "search", kind: "control", field: "reference", operator: "contains", componentId: "list" }],
        mode: "operations", candidate: { operations: [{
            type: "component.update", componentId: "list", changes: { controls: [filter, number] },
        }] },
        taskProgress: { items: [list, search, status].map(item => ({ ...item, ...done })) },
    })
}
