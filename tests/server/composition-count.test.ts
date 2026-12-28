import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { fixturePrepareRead, fixtureSchema } from "../fixtures/assistant-input.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assertClarification, assertDraft, assistantInput, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const datasourceId = randomUUID()
const rows = {
    id: "rows",
    datasourceId,
    table: "orders",
    fields: ["name", "amount"],
    filters: [],
    operation: { id: "data.query", version: 2 } as const,
    sql: "SELECT name, amount FROM orders WHERE name = :p0",
    parameters: {"p0":"private-guard"},
}
const table = { type: "table", id: "list", title: "订单明细", queryId: rows.id }
const card = { type: "count", id: "total", title: "订单数", queryId: rows.id }
const original = { ...card, filters: [{ field: "amount", operator: "gt", value: 732851 }] }
const peer = { ...card, id: "peer", title: "特价订单", filters: [{ field: "amount", operator: "lt", value: 852137 }] }
const current = workspaceDocumentSchema.parse({ version: 2, title: "订单", queries: [rows], components: [original, peer, table] })
const source = {
    getPublic: () => ({ id: datasourceId, name: "test", engine: "sqlite" as const }),
    isScopeCurrent: () => true,
    prepareRead: fixturePrepareRead,
    describe: async () => fixtureSchema({
        warnings: [],
        tables: [{ name: rows.table, columns: [{ name: "name", type: "TEXT" }, { name: "amount", type: "INTEGER" }] }],
    }),
}
const rename = { kind: "rename", targetId: card.id, title: "销售" }
const change = { kind: "update", targetId: card.id, aspect: "countFilters" }
const clear = "将订单数改为销售，清空卡片筛选"
const renamed = { ...card, title: rename.title }
const patch = (componentId: string, filters: object[] | null) => ({ type: "component.update", componentId, changes: { filters } })

async function turn(instruction: string, actions: object[], operations: object[], correction?: object[], document = current, confirm = false) {
    const before = structuredClone(document)
    let requests = 0
    // Authorized SQL definitions include static parameters. A card's saved
    // filter values are private, including when several cards share that SQL.
    const privateValues = /732851|852137/
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit(context) {
            assert.partialDeepStrictEqual(context, { queries: [{ id: rows.id, parameters: rows.parameters }] })
            assert.doesNotMatch(JSON.stringify(context), privateValues)
            return toolCall("plan_workspace", { actions })
        },
        async request(context) {
            assert.doesNotMatch(JSON.stringify(context), privateValues)
            // A different operation cannot be submitted as a presentation-only
            // repair. Explicitly replace the plan and revalidate every target.
            if (correction && "revision" in (context as object)) return toolCall("replan", {})
            requests++
            assert.deepEqual((context as { editPlan?: object }).editPlan, {
                actions: actions.filter(action => action !== rename),
            })
            if (requests > 1 && !correction) {
                assert.match(JSON.stringify(context), /validation|correction/)
                return {kind:"finish",blocks:[{kind:"question",text:"请核实目标。",options:[]}]}
            }
            if (requests > 1) assert.ok(correction && requests === 2, "Only one planned correction is expected")
            return toolCall("propose_workspace", { mode: "operations", candidate: { operations: requests === 1 ? operations : correction } })
        },
    }))
    // A normal chat turn has no selected component. Only the planned filter change identifies the card.
    try {
        const input = assistantInput({ current: document, instruction, datasourceIds: [datasourceId] })
        const blocks = await assistant.turn(input, turnOptions)
        assert.equal(blocks.length, 1)
        assert.ok(requests === 2 || (!correction && requests === 1))
        if (!confirm || blocks[0]?.kind === "draft") return blocks[0]
        const q = assertClarification(blocks)
        assert.match(q.text, /已保存/)
        assert.doesNotMatch(q.text, privateValues)
        requests = 0
        const [accepted] = await assistant.turn({ ...input, requestId: randomUUID(), instruction: q.options[0]!.label,
            continuation: { choices: q.options, choicesRef: q.choicesRef, optionIndex: 0 } }, turnOptions)
        return accepted
    } finally {
        assert.deepEqual(document, before)
        assert.ok(requests > 0)
    }
}

async function run(instruction: string, actions: object[], operations: object[], correction?: object[]) {
    const block = await turn(instruction, actions, operations, correction, current, true)
    assert.ok(block?.kind === "draft" && block.mode === "edit")
    return block.document
}

test("chat can rename a count and replace its existing private threshold in either plan order", async () => {
    const filters = [{ field: "amount", operator: "gt", value: 10 }]
    for (const actions of [[rename, change], [change, rename]]) {
        const result = await run("将订单数改为销售，只统计 amount > 10", actions, [patch(card.id, filters)])
        assert.deepEqual(result, { ...current, components: [{ ...renamed, filters }, peer, table] })
    }
})

test("clearing one count removes only its own filter and preserves the shared query and peer", async () => {
    const result = await run(clear, [rename, change], [patch(card.id, null)])
    assert.deepEqual(result, { ...current, components: [renamed, peer, table] })
})

test("echoing a count title cannot masquerade as an already cleared private filter", async () => {
    const echo = { type: "component.update", componentId: card.id, changes: { title: card.title } }
    const result = await run("清空卡片筛选", [change], [echo], [patch(card.id, null)])
    assert.deepEqual(result, { ...current, components: [card, peer, table] })
})

const view = { kind: "cards", titleField: "name" }
const showCards = { kind: "update", targetId: table.id, aspect: "recordView" }
const setView = { type: "component.update", componentId: table.id, changes: { recordView: view } }
const asCards = workspaceDocumentSchema.parse({ ...current, components: [original, peer, { ...table, recordView: view }] })

test("an unrelated no-op on the planned table must not suppress its requested view change", async () => {
    const unrelated = { type: "component.update", componentId: table.id, changes: { form: null } }
    assert.deepEqual(await run("订单明细改成卡片", [showCards], [unrelated], [setView]), asCards)
})

test("repeating the exact record view returns a no-op message without a draft or another model call", async () => {
    const block = await turn("订单明细改成卡片", [showCards], [setView], undefined, asCards)
    assert.ok(block?.kind === "text")
    assert.match(block.text, /当前配置相同|未重复保存/)
})

test("a model plan alone cannot authorize dropping a private count filter", async () => {
    assertClarification([(await turn("将订单数改为销售，保留原筛选", [rename, change], [patch(card.id, null)]))!])

})

test("a planned clear cannot remove the peer's filter instead of or alongside the target", async () => {
    const wrong = patch(peer.id, null)
    for (const operations of [[wrong], [patch(card.id, null), wrong]]) {
        assertClarification([(await turn(clear, [rename, change], operations))!])
    }
})

test("identifying a count filter owner does not narrow binding validation of a simultaneous table update", async () => {
    const actions = [rename, change, { kind: "update", targetId: table.id, aspect: "controls" }]
    const control = { id: "amountFilter", field: "amount", label: "金额", operator: "eq", valueType: "integer" }
    const apply = (valueType: string, field = "amount") => turn(clear + "，给订单明细加金额筛选", actions, [
        patch(card.id, null),
        { type: "component.update", componentId: table.id, changes: { controls: [{ ...control, valueType, field }] } },
    ], undefined, current, field === "amount")
    assert.deepEqual(assertDraft([(await apply("integer"))!]), { ...current, components: [renamed, peer, { ...table, controls: [control] }] })
    assert.deepEqual(assertDraft([(await apply("text"))!]), { ...current, components: [renamed, peer, { ...table, controls: [control] }] })
    assertClarification([(await apply("text", "unseen"))!])
})
