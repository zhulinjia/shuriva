import assert from "node:assert/strict"
import type { TaskProgress } from "../../shared/schemas/task-progress.js"
import { toolCall, type MockContext } from "./assistant-input.js"

type Input = MockContext & {
    instruction: string
    sources: { id: string }[]
    toolCatalog?: { name: string }[]
    recovery?: { tool: string }
    taskProgress?: TaskProgress
}

export function assertRecoveryTools(tools: string[], action: "update_task_progress" | "propose_workspace") {
    assert.ok(tools.includes(action) && tools.includes("propose_workspace"))
    assert.ok(tools.includes("update_task_progress") && tools.includes("validate_query"))
    assert.ok(!tools.includes("replan") && !tools.includes("plan_workspace"))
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
    const filter = { field: "status", operator: "eq", label: "订单状态" }
    const number = { field: "reference", operator: "contains", label: "搜索订单号" }
    const recover = context.recovery?.tool === "propose_workspace"
    if (recover && !context.taskProgress) {
        assert.ok(create)
        assertRecoveryTools(context.toolCatalog?.map(item => item.name) ?? [], "update_task_progress")
        return toolCall("update_task_progress", { items: [
            { ...list, status: "in_progress" }, missing, { ...status, status: "in_progress" },
        ] })
    }
    if (!create && !context.results.length) return toolCall("describe_workspace", {})
    if (!context.results.some(item => item.tool === "describe_dataset")) {
        return toolCall("describe_dataset", { sourceId, tableName: "orders" })
    }
    if (create) {
        if (recover) assertRecoveryTools(context.toolCatalog?.map(item => item.name) ?? [], "propose_workspace")
        return toolCall("propose_workspace", {
            create: {
                title: "订单管理",
                queries: [{ id: "orders", datasourceId: sourceId, sql: "SELECT id, reference, status FROM orders ORDER BY id", limit: 20 }],
                components: [{ type: "table", id: "list", title: recover ? "按状态核对的订单" : "订单列表", queryId: "orders",
                    controls: recover ? [filter] : [{ ...number, field: "wrong_reference" }, filter] }],
            },
            ...(recover && { taskProgress: { items: [missing] } }),
        })
    }
    assert.match(context.instruction, /第 1 项.*订单号对应 reference/)
    assert.equal(context.recovery, undefined)
    assert.deepEqual(context.taskProgress?.items.map(item => item.id), ["search"])
    return toolCall("propose_workspace", {
        operations: [{
            type: "component.update", componentId: "list", changes: { controls: [filter, number] },
        }],
        taskProgress: { items: [] },
    })
}
