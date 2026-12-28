import assert from "node:assert/strict"
import type { Delivery } from "../../server/ai/schemas/delivery.js"
import type { TaskProgress } from "../../shared/schemas/task-progress.js"

export type ReviewContext = {
    delivery?: Delivery
    proposed?: TaskProgress
    facts?: { ref: string; kind: string; componentId: string; field?: string }[]
}

export function fixtureDelivery(scenario: string | undefined, instruction: string, goal: Delivery["goal"]): Delivery {
    if (scenario === "repeated-repair.browser.js") return {
        goal, requirements: [
            { id: "rows", requirement: "创建订单管理工作台", proof: "component" },
            { id: "search", requirement: "搜索订单号", proof: "control" },
            { id: "status", requirement: "按订单状态筛选", proof: "control" },
        ],
    }
    if (scenario === "partial-workspace.browser.js") {
        if (instruction === "还想按订单号筛选和定时提醒。") return {
            goal, requirements: [
                { id: "number", requirement: "订单号筛选", proof: "control" },
                { id: "notify", requirement: "定时提醒", proof: "component" },
            ],
        }
        return { goal, requirements: [
            { id: "rows", requirement: "订单列表", proof: "component" },
            { id: "field", requirement: "订单筛选", proof: "control" },
            { id: "weekly", requirement: "发送周报", proof: "component" },
        ] }
    }
    return { goal, requirements: [{ requirement: instruction }] }
}

// Exercise the separate reviewer. Completed tasks must point to an actual
// generated control or component, even for the recovery and continuation turns.
export function fixtureReview({ delivery, proposed, facts }: ReviewContext) {
    assert.ok(delivery && proposed && facts)
    assert.deepEqual(proposed.items.map(({ id, requirement }) => ({ id, requirement })),
        delivery.requirements.map(({ id, requirement }) => ({ id, requirement })))
    const items = proposed.items.map(({ id, status, reason, suggestion }) => {
        if (status !== "completed") return { taskId: id, status, reason, suggestion }
        const field = id === "rows" ? undefined : id === "number" || id === "search" ? "reference" : "status"
        const fact = facts.find(f => f.componentId === "list" && (field ? f.kind === "control" && f.field === field : f.kind === "component"))
        assert.ok(fact)
        return { taskId: id, status, refs: [fact.ref] }
    })
    return { decision: "deliver", items }
}
