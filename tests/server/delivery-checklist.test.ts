import assert from "node:assert/strict"
import test from "node:test"
import { checkReview, expectedItems, reviewPolicy, type ReviewIssueDetail } from "../../server/ai/delivery-checklist.js"
import type { DeliveryFact } from "../../server/ai/delivery-facts.js"
import type { DeliveryTarget } from "../../server/ai/schemas/delivery-target.js"
import { deliveryTargetsSchema, reviewFor } from "../../server/ai/schemas/delivery.js"
import type { Turn } from "../../server/ai/turn-state.js"
import type { TaskProgress } from "../../shared/schemas/task-progress.js"

test("review reservations distinguish single display checks, mappings and mandatory obligations", () => {
    const delivery = { goal: "edit" as const, requirements: [{ requirement: "调整展示" }] }
    const column = { taskId: "t1", componentId: "list", field: "value", kind: "column" as const }
    assert.deepEqual(reviewPolicy({ delivery, targets: [{ ...column, check: "display" }] }), {
        mandatory: false, reserve: true, reserveRecovery: false, checkEvidence: true,
    })
    for (const kind of ["dictionary", "color"] as const) {
        const mapping = [{ ...column, kind }]
        assert.equal(reviewPolicy({ delivery, targets: mapping }).checkEvidence, false)
        assert.deepEqual(reviewPolicy({ delivery: { ...delivery, goal: "create" }, targets: mapping }), {
            mandatory: false, reserve: false, reserveRecovery: false, checkEvidence: true,
        })
    }
    const mandatory = { mandatory: true, reserve: true, reserveRecovery: true, checkEvidence: false }
    assert.deepEqual(reviewPolicy({ delivery: { ...delivery, allOrNothing: true } }), mandatory)
    assert.deepEqual(reviewPolicy({ delivery, targets: [column, { ...column, field: "other" }] }), mandatory)
})

const member = { componentId: "member" }
const filters = { kind: "control", ...member, scope: "component" } as const
const code = { ...filters, operator: "contains", field: "reference" } as const
const level = { ...filters, operator: "eq", field: "level" } as const
const actual: DeliveryFact[] = [
    { ref: "f1", kind: "component", ...member },
    { ref: "f2", kind: "component", componentId: "stock" },
    { ref: "f3", ...code, controlId: "search" },
    { ref: "f4", ...level, controlId: "level" },
    { ref: "f5", kind: "cards", componentId: "stock" },
    { ref: "f6", kind: "column", ...member, field: "level", role: "subtitle" },
    { ref: "f7", kind: "color", ...member, field: "level", colored: 3, distinct: 2 },
]

function trial(targets: DeliveryTarget[], items: unknown[], records = actual) {
    const facts = new Map(records.map(f => [f.ref, f]))
    const delivery = { goal: "create" as const, requirements: [
        { requirement: "甲", proof: targets[0]!.kind }, { requirement: "乙", proof: targets.at(-1)!.kind },
    ] }
    const plan = expectedItems({ context: {}, targets } as Turn, delivery, facts)
    const accepted = new Map<string, TaskProgress["items"][number]>()
    const rejected = new Map<string, ReviewIssueDetail>()
    const result = checkReview({ decision: "deliver", items }, plan, facts, accepted, (task, error) => rejected.set(task.taskId, error))
    return { accepted, rejected, result }
}
const targets = [{ ...code, taskId: "t1" }, { ...level, taskId: "t2" }]
const done = (taskId: string, ...refs: string[]) => ({ taskId, status: "completed", refs })

test("composite targets consume two of the forty available proof references within their own task", () => {
    const targets = Array.from({ length: 21 }, (_, index) => ({
        taskId: "t1", componentId: "table", kind: "dictionary", colors: "distinct", field: "f" + index,
    }))
    assert.equal(deliveryTargetsSchema.safeParse(targets.slice(0, 20)).success, true)
    assert.equal(deliveryTargetsSchema.safeParse(targets).success, false)
    targets[20]!.taskId = "t2"
    assert.equal(deliveryTargetsSchema.safeParse(targets).success, true)
})

test("controls cannot exchange refs or share a different binding", () => {
    const swapped = trial(targets, [done("t1", "f4"), done("t2", "f3")])
    assert.equal(swapped.accepted.size, 0)
    assert.deepEqual([...swapped.rejected.values()].map(r => r.issue), ["review_field_mismatch", "review_field_mismatch"])
    const reused = trial(targets, [done("t1", "f3"), done("t2", "f3")], actual.filter(f => f.ref !== "f4"))
    assert.deepEqual([...reused.accepted.keys()], ["t1"])
    assert.equal(reused.rejected.get("t2")?.issue, "review_field_mismatch")
})

test("a card from another component, the wrong role and insufficient distinct colors cannot prove the task", () => {
    const mismatch = trial([{ taskId: "t1", kind: "cards", ...member },
        { taskId: "t2", kind: "column", field: "level", role: "title", ...member }], [done("t1", "f5"), done("t2", "f6")])
    assert.equal(mismatch.accepted.size, 0)
    assert.equal(mismatch.rejected.get("t2")?.issue, "review_role_mismatch")
    const incomplete = trial([...targets, { taskId: "t2", kind: "color", field: "level", ...member, colors: "distinct" }],
        [done("t1", "f3"), done("t2", "f4", "f7")])
    assert.equal(incomplete.accepted.size, 1)
    assert.equal(incomplete.rejected.get("t2")?.issue, "review_incomplete")
})

test("unrecognized, missing, duplicate, malformed and unsupported refs never replace valid siblings", () => {
    const first = done("t1", "f3")
    const second = done("t2", "f4")
    const extra = trial(targets, [second, done("unknown", "f1"), first])
    assert.equal(extra.result.extra, true)
    assert.deepEqual([...extra.accepted.keys()], ["t1", "t2"])
    for (const others of [[], [second, second], [done("t2", "f999")], [{ ...second, reason: "" }],
        [{ status: "needs_input", taskId: "t2", reason: "未知" }], [{ status: "completed", refs: ["f4"] }]]) {
        const check = trial(targets, [first, ...others])
        assert.deepEqual([...check.accepted.keys()], ["t1"])
        assert.deepEqual([...check.rejected.keys()], ["t2"])
    }
    const contract = reviewFor(2)
    assert.ok(contract.safeParse({ decision: "deliver", items: [first, second] }).success)
    assert.ok(!contract.safeParse({ decision: "deliver", items: [first] }).success)
    assert.ok(!contract.safeParse({ decision: "deliver", items: [first, second], revision: "" }).success)
})
