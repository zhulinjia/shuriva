import assert from "node:assert/strict"
import type { Delivery } from "../../server/ai/schemas/delivery.js"
import type { TaskProgress } from "../../shared/schemas/task-progress.js"

export type ReviewContext = {
    delivery?: Delivery
    proposed?: TaskProgress
    expected?: { taskId: string; possibleRefs: string[] }[]
    facts?: { ref: string; kind: string; componentId: string; field?: string; display?: { format: string; precision?: number } }[]
}

export function fixtureDelivery(scenario: string | undefined, instruction: string, goal: Delivery["goal"]): Delivery {
    if (scenario === "repeated-repair.browser.js") return {
        goal, requirements: [
            { id: "rows", requirement: "创建订单管理工作台" },
            { id: "search", requirement: "搜索订单号" },
            { id: "status", requirement: "按订单状态筛选" },
        ],
    }
    if (scenario === "partial-workspace.browser.js") {
        if (instruction === "还想按订单号筛选和定时提醒。") return {
            goal, requirements: [
                { id: "number", requirement: "订单号筛选" },
                { id: "notify", requirement: "定时提醒" },
            ],
        }
        return { goal, requirements: [
            { id: "rows", requirement: "订单列表" },
            { id: "field", requirement: "订单筛选" },
            { id: "weekly", requirement: "发送周报" },
        ] }
    }
    return { goal, requirements: [{ requirement: instruction }] }
}

// Exercise the separate reviewer. Completed tasks must point to an actual
// generated control or component, even for the recovery and continuation turns.
export function fixtureReview({ delivery, proposed, facts, expected }: ReviewContext) {
    if (!proposed && expected?.length === 1) {
        const item = expected[0]!
        const counts = facts?.filter(f => f.kind === "count" && item.possibleRefs.includes(f.ref)) ?? []
        if (counts.length) {
            const ids = delivery?.goal === "create" ? ["alert", "total"] : ["alert"]
            assert.deepEqual(counts.map(f => f.componentId).sort(), ids)
            assert.equal(counts.length, item.possibleRefs.length)
            return { decision: "deliver", items: [{ taskId: item.taskId, status: "completed", refs: counts.map(f => f.ref) }] }
        }
        const metric = facts?.find(f => f.kind === "metric" && f.componentId === "amount")
        assert.ok(metric && item.possibleRefs.includes(metric.ref))
        assert.partialDeepStrictEqual(metric.display, { format: "number", precision: 2, scale: "unit" })
        return { decision: "deliver", items: [{ taskId: item.taskId, status: "completed", refs: [metric.ref] }] }
    }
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
