import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import type { CandidateBlock } from "../../server/ai/candidate-validation.js"
import { expectedItems } from "../../server/ai/delivery-checklist.js"
import { deliveryFacts } from "../../server/ai/delivery-facts.js"
import {
    acceptDeclaration, acceptTargets, canReviseDelivery, checkDestination, replanDelivery, restoreCheckpointTargets, withDeliveryDecision,
} from "../../server/ai/delivery-goal.js"
import type { DeliveryTarget } from "../../server/ai/schemas/delivery-target.js"
import { deliverySchema, type Delivery } from "../../server/ai/schemas/delivery.js"
import { stageCandidate } from "../../server/ai/task-delivery.js"
import type { Call, Turn } from "../../server/ai/turn-state.js"
import { rejectionFeedback } from "../../server/ai/validation-feedback.js"
import { prepareStageCall, stageIssues } from "../../server/ai/workspace-stage.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"

const query = { id: "q", datasourceId: randomUUID(), sql: "SELECT id, code FROM sample" }
const table = { id: "rows", title: "记录", type: "table", queryId: query.id }
const total = { id: "total", title: "数量", type: "count", queryId: query.id }
const details = { id: "a", requirement: "按指定方式显示代码" }
const quantity = { id: "b", requirement: "同时显示记录数" }
const column = { taskId: details.id, componentId: table.id, kind: "column", field: "code" } as const
const count = { taskId: quantity.id, componentId: total.id, kind: "count" } as const
const bySql = { taskId: details.id, componentId: table.id, kind: "query", queryId: query.id, intent: "changed" } as const

function draft(components: object[], sql = query.sql, mode: CandidateBlock["mode"] = "create"): CandidateBlock {
    return { kind: "draft", mode, document: workspaceDocumentSchema.parse({
        version: 2, title: "示例", components,
        queries: [{ ...query, operation: queryOperation, table: "sample", fields: ["id", "code"], sql }],
    }) }
}

function start(goal: Delivery["goal"] = "edit", requirements = [details], allOrNothing = true) {
    const turn = { options: {}, candidates: {
        reportTargets: (d: CandidateBlock) => new Set(d.document.components.map(c => c.id)),
        recordForm: () => ({}), reviewBaseline: () => draft([table]).document,
    } } as unknown as Turn
    acceptDeclaration(turn, { kind: "call", tool: "describe_dataset", args: {
        delivery: { goal, requirements, allOrNothing },
    } })
    return turn
}

function submit(turn: Turn, targets: DeliveryTarget[], args: Call["args"] = {}) {
    const call = prepareStageCall(turn, { kind: "call", tool: "propose_workspace", args: { ...args, targets } })
    return acceptTargets(turn, call)
}

function review(turn: Turn, candidate: CandidateBlock) {
    const facts = deliveryFacts(turn, candidate, turn.targets)
    return expectedItems(turn, turn.delivery!, facts).map(item => ({
        task: item.taskId, issue: item.issue, kinds: item.possibleRefs.map(ref => facts.get(ref)!.kind).sort(),
    }))
}

test("B09 a count replaces a metric without changing the task IDs, text or atomicity", () => {
    const turn = start("create", [details, quantity])
    assert.equal(deliverySchema.safeParse({ ...turn.delivery, requirements: [{ ...quantity, proof: "metric" }] }).success, false)
    const candidate = draft([table, total])
    submit(turn, [column, { ...count, kind: "metric", field: "n" }])
    assert.equal(review(turn, candidate)[1]?.issue, "review_kind_mismatch")
    replanDelivery(turn)
    submit(turn, [column, count])
    assert.deepEqual(turn.delivery, { goal: "create", requirements: [details, quantity], allOrNothing: true })
    assert.deepEqual(review(turn, candidate)[1], { task: quantity.id, issue: undefined, kinds: ["count"] })
})

test("B10 replacing a script goal with a request for calculated data verifies both the new query and its output, in either order", () => {
    for (const targets of [[bySql, column], [column, bySql]]) {
        const turn = start()
        submit(turn, [{ ...column, check: "transform", intent: "changed" }])
        replanDelivery(turn)
        submit(turn, targets)
        assert.equal(review(turn, draft([table], query.sql, "edit"))[0]?.issue, "review_intent_mismatch")
        const edited = draft([table], "SELECT id, UPPER(code) AS code FROM sample", "edit")
        assert.deepEqual(review(turn, edited), [{ task: details.id, issue: undefined, kinds: ["column", "query"] }])
    }
})

test("B11 a replacement transform proposal cannot claim an enabled display from a visible column", () => {
    const turn = start()
    submit(turn, [bySql, column])
    replanDelivery(turn)
    checkDestination(turn, { kind: "call", tool: "plan_transform", args: {} })
    submit(turn, [{ ...column, check: "transform" }])
    assert.equal(review(turn, draft([table]))[0]?.issue, "review_incomplete")
})

function firstGroup() {
    const turn = start("create", [details, quantity])
    const call = submit(turn, [column], { mode: "create", stage: { groups: [[details.id], [quantity.id]] },
        candidate: { version: 2, title: "示例", queries: [query], components: [table] } })
    turn.candidates.accepted = draft([table])
    assert.deepEqual(stageIssues(turn, call.stage!), [])
    stageCandidate(turn, "r1", call.args, call.stage)
    return turn
}

test("B12 a second group and a single submission verify the same bindings for each requirement", () => {
    const direct = start("create", [details, quantity])
    submit(direct, [column, count])
    const grouped = firstGroup()
    const next = submit(grouped, [count], { mode: "create", stage: { from: "r1" },
        candidate: { queries: [], components: [total] } })
    const candidate = draft([table, total])
    grouped.candidates.accepted = candidate
    assert.deepEqual(stageIssues(grouped, next.stage!), [])
    assert.deepEqual(review(grouped, candidate), review(direct, candidate))
})

test("B13 resubmitting a grouped checkpoint cannot rewrite a sibling or deactivate atomic delivery", () => {
    const turn = firstGroup()
    replanDelivery(turn)
    for (const patch of [{ requirements: [quantity] }, { allOrNothing: false }]) {
        assert.throws(() => acceptDeclaration(turn, { kind: "call", tool: "propose_workspace",
            args: { delivery: { ...turn.delivery, ...patch } } }), e => rejectionFeedback(e)?.[0]?.code === "destination")
    }
    submit(turn, [count, column])
    assert.equal(review(turn, draft([total]))[0]?.issue, "review_target_mismatch")
    assert.deepEqual(review(turn, draft([table, total])).map(i => i.kinds), [["column"], ["count"]])
})

function rejectsDowngrade(turn: Turn, replacement: DeliveryTarget[]) {
    assert.throws(() => submit(turn, replacement), e => rejectionFeedback(e)?.[0]?.code === "invalid_reference")
}

test("B14 only a checked checkpoint establishes filter and field obligations", () => {
    const filter = { ...column, kind: "control", operator: "eq" } as const
    const turn = start("edit", [details, quantity])
    submit(turn, [column, { ...filter, field: "wrong", operator: "contains" }, count])
    replanDelivery(turn)
    submit(turn, [count])
    assert.ok(review(turn, draft([table, total]))[0]?.issue)
    submit(turn, [column, count])
    submit(turn, [filter, count])
    assert.equal(turn.targetCoverage, undefined)
    submit(turn, [filter, column, count])
    const controls = [{ id: "search", label: "代码", field: "code", operator: "eq", valueType: "text" }]
    const candidate = draft([{ ...table, controls }, total])
    assert.deepEqual(review(turn, candidate)[0]?.kinds, ["column", "control"])
    turn.candidates.accepted = candidate
    stageCandidate(turn, "r1", {})
    rejectsDowngrade(turn, [column, count])
    rejectsDowngrade(turn, [filter, count])
    for (const restore of [false, true]) {
        submit(turn, [filter, { ...filter, controlId: "search" }, column, count])
        assert.equal(review(turn, candidate)[0]?.issue, "review_incomplete")
        if (restore) restoreCheckpointTargets(turn, candidate)
        else {
            replanDelivery(turn)
            submit(turn, [filter, column, count])
        }
        assert.deepEqual(review(turn, candidate)[0]?.kinds, ["column", "control"])
        assert.equal(review(turn, candidate)[0]?.issue, undefined)
    }
})

test("B15 a broad component target cannot stand in for a hidden field", () => {
    const turn = start("edit", [details, quantity])
    submit(turn, [column, count])
    turn.candidates.accepted = draft([table, total])
    stageCandidate(turn, "r1", {})
    replanDelivery(turn)
    submit(turn, [count])
    rejectsDowngrade(turn, [{ taskId: details.id, componentId: table.id, kind: "component" }, count])
    submit(turn, [column, count])
    assert.equal(review(turn, draft([{ ...table, columns: [{ field: "code", hidden: true }] }, total]))[0]?.issue,
        "review_field_mismatch")
})

function redeclare(turn: Turn, goal: Delivery["goal"], requirements = [details]) {
    const call = acceptDeclaration(turn, { kind: "call", tool: "propose_workspace",
        args: { delivery: { goal, requirements }, mode: goal === "edit" ? "operations" : "create" } })
    checkDestination(turn, call)
    return call
}

test("C13–14 a public discovery can become a draft without replan and retain atomic delivery", () => {
    for (const before of ["answer", "query"] as const) {
        for (const after of ["edit", "create"] as const) {
            const turn = start(before)
            assert.ok(canReviseDelivery(turn))
            const call = redeclare(turn, after, [details, quantity])
            assert.ok(!("delivery" in call.args))
            assert.deepEqual(turn.delivery, { goal: after, requirements: [details, quantity], allOrNothing: true })
            submit(turn, [column, count])
            assert.throws(() => redeclare(turn, after), e => rejectionFeedback(e)?.[0]?.code === "destination")
            assert.deepEqual(turn.targets, [column, count])
        }
    }
})

test("C14 an ordinary draft can regroup unverified requirements and replace the original targets", () => {
    const turn = start("edit", [details, quantity], false)
    submit(turn, [column, count])
    redeclare(turn, "edit")
    assert.deepEqual(turn.delivery?.requirements, [details])
    assert.equal(turn.targets, undefined)
    submit(turn, [bySql])
    assert.deepEqual(turn.targets, [bySql])
})

test("C20 a rejected decision leaves neither a declaration nor an activity receipt", () => {
    const turn = start("answer")
    const events: unknown[] = []
    turn.options.record = event => events.push(event)
    const before = turn.delivery
    assert.throws(() => withDeliveryDecision(turn, working => {
        redeclare(working, "edit")
        submit(working, [column, count])
    }), e => rejectionFeedback(e)?.[0]?.code === "invalid_reference")
    assert.equal(turn.delivery, before)
    assert.equal(turn.targets, undefined)
    assert.equal(turn.deliveryRequired, undefined)
    assert.deepEqual(events, [])
    withDeliveryDecision(turn, working => redeclare(working, "edit"))
    assert.equal(turn.delivery?.goal, "edit")
    assert.equal(turn.deliveryRequired, true)
    assert.equal(events.length, 1)
})

test("C20 read-only, private and source-only declarations cannot gain authority from revision", () => {
    for (const before of ["answer", "query", "create", "edit", "dictionary", "mutation"] as const) {
        for (const after of ["mutation", "dictionary"] as const) {
            const turn = start(before)
            replanDelivery(turn)
            if (before !== after) assert.throws(() => redeclare(turn, after), e => rejectionFeedback(e)?.[0]?.code === "destination")
            assert.equal(turn.delivery?.goal, before)
        }
    }
    const turn = start("answer")
    for (const tool of ["replan", "describe_workspace"]) {
        assert.throws(() => acceptDeclaration(turn, { kind: "call", tool,
            args: { delivery: { goal: "edit", requirements: [details] } } }), e => rejectionFeedback(e)?.[0]?.code === "destination")
        assert.equal(turn.delivery?.goal, "answer")
    }
    turn.privateContext = true
    assert.equal(canReviseDelivery(turn), false)
    assert.throws(() => redeclare(turn, "edit"), e => rejectionFeedback(e)?.[0]?.code === "destination")
})

test("B16 replanning cannot substitute an independent query for a workspace, or a mutation for a read", () => {
    for (const [goal, destination] of [["edit", "query"], ["query", "mutation"]] as const) {
        const turn = start(goal)
        replanDelivery(turn)
        assert.equal(turn.delivery?.goal, goal)
        assert.throws(() => checkDestination(turn, { kind: "call", tool: "propose_sql", args: { destination } }),
            e => rejectionFeedback(e)?.[0]?.code === "destination")
    }
})
