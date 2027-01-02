import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { assistantResponseSchema, taskBlocker } from "../../shared/schemas/assistant-turn.js"
import { assertDraft, readProposal, scriptedReads, toolCall } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const inspect = toolCall("describe_dataset", { sourceId, tableName: "events" })
const capabilities = toolCall("list_workspace_capabilities", { category: "query" })
const instruction = "创建一个订单管理工作台，可以搜索订单号，按订单状态筛选。"
const sql = "SELECT id, state AS order_status FROM events"
const path = ["candidate", "components", 0, "controls", 1, "field"]
const proposal = (field: string, operator = "eq") => readProposal(sourceId, sql, [{
    id: "table", type: "table", queryId: "q", title: "订单管理",
    controls: [{ field: "id", operator: "eq" }, { field, operator }],
}])
const explanation = { kind: "explanation", text: "第 2 个筛选框没有匹配到查询输出的订单状态字段，尚未生成预览。" }
const question = { kind: "question", text: "要按付款状态还是发货状态筛选？" }
const claim = { kind: "text", text: "已保存，共 12345 笔。" }

test("a rejected order status filter identifies the exact binding and supports either a patch or a fresh proposal", async () => {
    const patch = toolCall("repair_proposal", { revision: 1, edits: [{ path, op: "set", value: "order_status" }] })
    for (const next of [patch, proposal("order_status")]) {
        const trial = scriptedReads(sourceId, [inspect, proposal("state"), next])
        const doc = assertDraft(await trial.run(instruction))
        assert.partialDeepStrictEqual(doc.components[0], { controls: [
            { field: "id", operator: "eq" }, { field: "order_status", operator: "eq" },
        ] })
        assert.equal(trial.prepared.length, 1)
        assert.equal(trial.requests.length, 3)
        assert.ok(trial.contracts[2]?.includes("propose_workspace") && trial.contracts[2]?.includes("repair_proposal"))
        assert.partialDeepStrictEqual(trial.requests[2], {
            editable: [path], validation: [{
                path, code: "control_field", stage: "binding", constraint: {
                    availableFields: [{ field: "id" }, { field: "order_status", type: "text", operators: ["contains", "eq"] }],
                    control: { operator: "eq" },
                },
            }],
        })
    }
})

test("a fresh proposal still has to pass the filter and field checks before preflight", async () => {
    const trial = scriptedReads(sourceId, [
        inspect, proposal("private_missing_column"), proposal("order_status", "range"), proposal("order_status"),
    ])
    const doc = assertDraft(await trial.run(instruction))
    assert.partialDeepStrictEqual(doc.components[0], { controls: [{ field: "id" }, { field: "order_status", operator: "eq" }] })
    assert.doesNotMatch(JSON.stringify(trial.requests), /private_missing_column/)
    assert.partialDeepStrictEqual(trial.requests[3], {
        revision: 2,
        validation: [{ path: [...path.slice(0, -1), "operator"], constraint: { control: { field: "order_status", operator: "range" } } }],
    })
    assert.equal(trial.prepared.length, 1)
})

test("one correction can repair independent page and local bindings without changing an accepted control", async () => {
    const page = ["candidate", "components", 0, "pageFilters", 0, "operator"]
    const step = readProposal(sourceId, "SELECT id, state AS order_status, amount FROM events", [{
        id: "table", type: "table", title: "订单管理", queryId: "q",
        pageFilters: [{ field: "id", operator: "contains" }],
        controls: [{ field: "amount", operator: "range", label: "金额" }, { field: "unknown_secret", operator: "eq" }],
    }])
    const fix = toolCall("repair_proposal", { revision: 1, edits: [
        { op: "set", path, value: "order_status" }, { op: "set", path: page, value: "eq" },
    ] })
    const trial = scriptedReads(sourceId, [inspect, step, fix])
    const doc = assertDraft(await trial.run(instruction))
    assert.equal(trial.prepared.length, 1)
    assert.equal(trial.requests.length, 3)
    assert.partialDeepStrictEqual(trial.requests[2], { editable: [page, path], validation: [
        { path: page, code: "control_operator", constraint: { filterableCount: 3, control: { field: "id", operator: "contains" } } },
        { path, code: "control_field", constraint: { filterableCount: 3, control: { operator: "eq" } } },
    ] })
    assert.doesNotMatch(JSON.stringify(trial.requests), /unknown_secret/)
    assert.partialDeepStrictEqual(doc.components[0], {
        pageFilters: [{ field: "id", operator: "eq" }],
        controls: [{ field: "amount", operator: "range", label: "金额" }, { field: "order_status", operator: "eq" }],
    })
})

test("a batch of binding errors never expands the correction list beyond the diagnostic limit", async () => {
    const controls = Array.from({ length: 8 }, (_, i) => ({ field: "unverified_" + i, operator: "eq" }))
    const rejected = readProposal(sourceId, sql, [{ id: "orders", type: "table", title: "列表", queryId: "q", controls }])
    const trial = scriptedReads(sourceId, [inspect, rejected, proposal("order_status")])
    assertDraft(await trial.run(instruction))
    const next = trial.requests[2] as { validation: unknown[]; editable: unknown[] }
    assert.equal(next.validation.length, 6)
    assert.equal(next.editable.length, 6)
    assert.doesNotMatch(JSON.stringify(trial.requests), /unverified_/)
})

test("an unresolved binding remains the primary diagnosis if the model keeps reading capability help", async () => {
    const trial = scriptedReads(sourceId, [inspect, proposal("state"), capabilities, capabilities, capabilities, capabilities])
    const blocks = await trial.run(instruction)
    const notice = blocks.at(-1)
    assert.ok(notice?.kind === "question" && notice.blocked === "repeat_read")
    assert.match(notice.text, /第 2 个筛选框.*字段.*未生成预览/)
    assert.doesNotMatch(notice.text, /反复核对|选一项操作|原筛选条件|order_status/)
    assert.equal(trial.prepared.length, 0)
    assert.partialDeepStrictEqual(trial.requests.at(-2), { progress: { repeatRisk: true } })
    assert.partialDeepStrictEqual(trial.requests.at(-1), { purpose: "explain_failure", stopped: "repeat_read",
        failedCheck: { code: "control_field" }, readSummary: { executed: 2, cached: 3 } })
})

test("the model may explain a failure with checked evidence, optionally ask a question, and cannot attach a success claim", async () => {
    for (const ask of [false, true]) {
        const finish = { kind: "finish", blocks: [claim, { ...explanation, refs: ["r1"] }, ...(ask ? [question] : [])] }
        const trial = scriptedReads(sourceId, [inspect, proposal("state"), capabilities, capabilities, finish])
        const blocks = await trial.run(instruction)
        assistantResponseSchema.parse({ requestId: randomUUID(), traceId: randomUUID(), blocks })
        assert.equal(taskBlocker(blocks), ask ? undefined : "validation")
        assert.deepEqual(blocks.map(b => b.kind), ask ? ["evidence", "text", "question"] : ["evidence", "text"])
        assert.partialDeepStrictEqual(blocks[1], { modelText: true, text: explanation.text, refs: ["r1"] })
        if (ask) assert.partialDeepStrictEqual(blocks[2], { modelText: true, text: question.text })
        assert.doesNotMatch(JSON.stringify(blocks), /12345|已保存/)
        assert.equal(trial.prepared.length, 0)
    }
})

test("a preflight explanation is not a delivery and an invented reference cannot pass", async () => {
    const preflight = toolCall("validate_query", { sourceId, sql })
    const finish = { kind: "finish", blocks: [{ kind: "explanation", text: "仅完成了预检，没有执行查询。", refs: ["r2"] }] }
    const trial = scriptedReads(sourceId, [inspect, preflight, { kind: "finish", blocks: [{ ...explanation, refs: ["r99"] }] }, finish])
    const blocks = await trial.run(instruction)
    assert.partialDeepStrictEqual(trial.requests.at(-1), { validation: [{ code: "invalid_reference", path: ["blocks", 0, "refs", 0] }] })
    assert.partialDeepStrictEqual(blocks, [{ kind: "text", refs: ["r2"], modelText: true,systemFacts:"只读查询已通过预检，未执行查询或保存工作台。" }])
    assert.equal(trial.prepared.length, 1)
})
