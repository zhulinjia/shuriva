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
const current = workspaceDocumentSchema.parse({ version: 3, title: "订单", queries: [rows], components: [original, peer, table] })
const source = {
    getPublic: () => ({ id: datasourceId, name: "test", engine: "sqlite" as const }),
    isScopeCurrent: () => true,
    prepareRead: fixturePrepareRead,
    describe: async () => fixtureSchema({
        warnings: [],
        tables: [{ name: rows.table, columns: [{ name: "name", type: "TEXT" }, { name: "amount", type: "INTEGER" }] }],
    }),
}
const rename = { type: "component.update", componentId: card.id, changes: { title: "销售" } }
const clear = "将订单数改为销售，清空卡片筛选"
const renamed = { ...card, title: rename.changes.title }
const patch = (componentId: string, filters: object[] | null) => ({ type: "component.update", componentId, changes: { filters } })

async function turn(instruction: string, operations: object[], correction?: object[], document = current, confirm = false) {
    const before = structuredClone(document)
    let requests = 0
    // Authorized SQL definitions include static parameters. A card's saved
    // filter values are private, including when several cards share that SQL.
    const privateValues = /732851|852137/
    const assistant = new WorkspaceAssistant(source, () => ({
        async request(context) {
            assert.doesNotMatch(JSON.stringify(context), privateValues)
            requests++
            assert.ok(!("editPlan" in (context as object)))
            if (requests > 1 && !correction) {
                assert.match(JSON.stringify(context), /validation|correction/)
                return {kind:"finish",blocks:[{kind:"question",text:"请核实目标。",options:[]}]}
            }
            if (requests > 1) assert.ok(correction && requests === 2, "Only one correction is expected")
            return toolCall("propose_workspace", { operations: requests === 1 ? operations : correction })
        },
    }))
    // A normal chat turn has no selected component. The proposed edit identifies the card.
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

async function run(instruction: string, operations: object[], correction?: object[]) {
    const block = await turn(instruction, operations, correction, current, true)
    assert.ok(block?.kind === "draft" && block.mode === "edit")
    return block.document
}

test("chat can rename a count and replace its existing private threshold in either order", async () => {
    const filters = [{ field: "amount", operator: "gt", value: 10 }]
    const update = patch(card.id,filters)
    for (const actions of [[rename, update], [update, rename]]) {
        const result = await run("将订单数改为销售，只统计 amount > 10", actions)
        assert.deepEqual(result, { ...current, components: [{ ...renamed, filters }, peer, table] })
    }
})

test("clearing one count removes only its own filter and preserves the shared query and peer", async () => {
    const result = await run(clear, [rename, patch(card.id, null)])
    assert.deepEqual(result, { ...current, components: [renamed, peer, table] })
})

test("echoing a count title cannot masquerade as an already cleared private filter", async () => {
    const echo = { type: "component.update", componentId: card.id, changes: { title: card.title } }
    const result = await turn("清空卡片筛选", [echo])
    assert.ok(result?.kind === "text")
    assert.match(result.text,/当前配置相同|未重复保存/)
})

const view = { kind: "cards", titleField: "name" }
const setView = { type: "component.update", componentId: table.id, changes: { recordView: view } }
const asCards = workspaceDocumentSchema.parse({ ...current, components: [original, peer, { ...table, recordView: view }] })

test("a rejected table edit can be corrected with an explicit record view", async () => {
    const unrelated = { type: "component.update", componentId: table.id, changes: { columns: [{ field: "unseen", width: 140 }] } }
    assert.deepEqual(await run("订单明细改成卡片", [unrelated], [setView]), asCards)
})

test("repeating the exact record view returns a no-op message without a draft or another model call", async () => {
    const block = await turn("订单明细改成卡片", [setView], undefined, asCards)
    assert.ok(block?.kind === "text")
    assert.match(block.text, /当前配置相同|未重复保存/)
})

test("a proposed edit alone cannot authorize dropping a private count filter", async () => {
    assertClarification([(await turn("将订单数改为销售，保留原筛选", [rename, patch(card.id, null)]))!])

})

test("a proposed clear cannot remove the peer's filter instead of or alongside the target", async () => {
    const wrong = patch(peer.id, null)
    for (const operations of [[wrong], [patch(card.id, null), wrong]]) {
        assertClarification([(await turn(clear, [rename, ...operations]))!])
    }
})

test("identifying a count filter owner does not narrow binding validation of a simultaneous table update", async () => {
    const control = { id: "amountFilter", field: "amount", label: "金额", operator: "eq" }
    const apply = (field = "amount", extra = {}) => turn(clear + "，给订单明细加金额筛选", [
        rename, patch(card.id, null),
        { type: "component.update", componentId: table.id, changes: { controls: [{ ...control, field, ...extra }] } },
    ], undefined, current, field === "amount" && !Object.keys(extra).length)
    assert.deepEqual(assertDraft([(await apply())!]), { ...current, components: [renamed, peer,
        { ...table, controls: [{ ...control, valueType: "integer" }] }] })
    assertClarification([(await apply("amount", { valueType: "text" }))!])
    assertClarification([(await apply("unseen"))!])
})
