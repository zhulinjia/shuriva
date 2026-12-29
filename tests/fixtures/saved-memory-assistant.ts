import assert from "node:assert/strict"
import type { SavedRule } from "../../shared/schemas/workspace-memory.js"
import { partialWorkspaceStep } from "./partial-workspace-assistant.js"
import { fixtureDelivery } from "./workspace-review.js"

type Context = Parameters<typeof partialWorkspaceStep>[0] & {
    workspaceRules?: { items: Pick<SavedRule, "id" | "title" | "requirement" | "componentId" | "overrides">[] }
    workspaceTask?: { total: number }
    dialogue?: unknown[]
}

// Echo only the server's effective rules. A previous conversation, an order
// value or the user's test instruction cannot supply the expected answer.
export function savedMemoryStep(context: Context) {
    assert.doesNotMatch(JSON.stringify(context), /SO-\d{2}/)
    if (context.instruction === "以后请按付款日统计销售额，列表按日期排序，金额显示两位小数。") {
        assert.ok(!context.workspaceRules?.items.length)
        if (!context.results.length) return { kind: "call", tool: "suggest_workspace_rule", args: {
            delivery: { goal: "answer", requirements: [{ requirement: "提出统计日期口径" }] },
            rule: { title: "统计日期", requirement: "按付款日统计销售额" },
        } }
        assert.equal(context.results.at(-1)?.tool, "suggest_workspace_rule")
        if (context.results.length === 1) return { kind: "call", tool: "suggest_workspace_rule", args: {
            rule: { title: "列表排序", requirement: "列表按日期排序", componentId: "list" },
        } }
        if (context.results.length === 2) return { kind: "call", tool: "suggest_workspace_rule", args: {
            rule: { title: "金额展示", requirement: "金额显示两位小数" },
        } }
        return { kind: "finish", blocks: [{ kind: "text", text: "三条业务规则待分别确认。", refs: [] }] }
    }
    if (context.instruction === "核对当前工作台规则") {
        assert.ok(!context.dialogue?.length)
        assert.equal(context.workspaceTask, undefined)
        const rules = context.workspaceRules?.items ?? []
        if (rules.length > 1) {
            const parent = rules.find(rule => rule.title === "统计日期")
            assert.ok(parent)
            const scoped = rules.find(rule => rule.title === "列表汇总")
            assert.equal(scoped?.componentId, "list")
            assert.equal(scoped.overrides, parent.id)
        }
        const text = rules.map(rule => rule.title + "，" + rule.requirement).join("。") || "没有已启用的规则。"
        return { kind: "finish", blocks: [{ kind: "text", text, refs: [] }] }
    }
    const clarification = context.instruction === "按订单状态，先核对筛选范围，不要修改工作台。"
    if (clarification || context.workspaceTask) {
        assert.equal(context.workspaceTask?.total, 3)
        assert.deepEqual(context.taskProgress?.items.map(item => item.id), ["rows", "field", "weekly"])
        if (clarification) {
            assert.ok(context.dialogue?.length)
            return { kind: "finish", blocks: [{ kind: "text", text: "筛选字段为订单状态。", refs: [] }] }
        }
        return { kind: "finish", blocks: [{ kind: "question", text: "请指定订单筛选字段。", options: [] }] }
    }
    const pausedOnly = context.instruction === "创建订单列表，暂停订单筛选，跳过发送周报。"
    const action = partialWorkspaceStep(pausedOnly
        ? { ...context, instruction: "创建订单列表，支持按字段筛选，定时发送周报。" }
        : context)
    if (pausedOnly && action.tool === "propose_workspace") {
        return { ...action, args: { ...action.args, taskProgress: { items: [
            { id: "rows", requirement: "订单列表", status: "completed", componentIds: ["list"] },
            { id: "field", requirement: "订单筛选", status: "paused" },
            { id: "weekly", requirement: "发送周报", status: "skipped" },
        ] } } }
    }
    if (context.results.length) return action
    const delivery = fixtureDelivery("partial-workspace.browser.js", context.instruction, "create")
    return { ...action, args: { ...action.args, delivery } }
}
