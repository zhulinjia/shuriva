import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput, finishDraft, scriptedDraft, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"

const id = randomUUID()
const other = randomUUID()
const schema = {
    tables: [{ name: "items", columns: ["id", "unused"].map((name) => ({ name, type: "TEXT" })) }],
    warnings: [], preferences: emptyDatasourcePreferences(),
}
const sources = {
    getPublic: (key: string) => ({ id: key, name: key, engine: "sqlite" as const }),
    describe: async () => schema, isScopeCurrent: () => true,
}
const query = { id: "q", datasourceId: id, table: "items", fields: ["id"] }
const table = { id: "main", type: "table", title: "明细", queryId: "q" }
const count = { id: "num", type: "count", title: "数量", queryId: "q" }
const current = workspaceDocumentSchema.parse({ version: 2, title: "核对", queries: [query], components: [table, count] })
const task = { current, instruction: "添加 unused 等于 open 的筛选", datasourceIds: [id] }
const filter = { field: "unused", operator: "eq", value: "open" }

test("projection, sort, fixed filters, controls and card filters need actual field evidence even on the same table", async () => {
    const invalid = { reason: "ai_invalid_workspace" }
    for (const patch of [
        { queries: [{ ...query, fields: ["unused"] }] },
        { queries: [{ ...query, orderBy: { field: "unused", direction: "asc" } }] },
        { queries: [{ ...query, filters: [filter] }] },
        { components: [{ ...table, controls: [{ id: "u", field: "unused", label: "Search", operator: "eq", valueType: "text" }] }, count] },
        { components: [table, { ...count, filters: [filter] }] },
    ]) {
        await assert.rejects(scriptedDraft(sources, task, "replace", () => ({ ...current, ...patch })), invalid)
    }
    await assert.rejects(scriptedDraft(sources, { ...task, targetComponentId: "num" }, "count", () => ({ filters: [filter] })), invalid)
    const operations = [{ type: "query.addFilter", queryId: query.id, filter }]
    await assert.rejects(scriptedDraft(sources, task, "operations", () => ({ operations })), invalid)
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            const { results } = context as MockContext
            if (!results.length) return toolCall("describe_dataset", { sourceId: id, tableName: "items" })
            if (results.length === 1) return toolCall("propose_workspace", { mode: "operations", candidate: { operations } })
            return finishDraft("r2")
        },
    }))
    const [block] = await assistant.turn(assistantInput(task), turnOptions)
    assert.ok(block?.kind === "draft")
    assert.deepEqual(block.document.queries[0]?.filters, [filter])
    assert.deepEqual(current.queries[0]?.filters, [])
})

test("an explicit table selection in a multi-source editor keeps unrelated bindings out of context and preserves them", async () => {
    const full = workspaceDocumentSchema.parse({ ...current, queries: [query, { ...query, id: "other", datasourceId: other }],
        components: [table, count, { ...table, id: "private", title: "unrelated", queryId: "other" }] })
    let editing = false
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            const { results } = context as MockContext
            if (!editing) return !results.length ? toolCall("list_datasets", {})
                : { kind: "finish", blocks: [{ kind: "evidence", ref: "r1" }] }
            assert.ok(!JSON.stringify(context).includes(other) && !JSON.stringify(context).includes("unrelated"))
            if (!results.length) return toolCall("describe_workspace", {})
            if (results.length === 1) return toolCall("propose_workspace", { mode: "operations",
                candidate: { operations: [{ type: "component.rename", componentId: "main", title: "已核对" }] } })
            return finishDraft("r2")
        },
    }))
    const input = assistantInput({ ...task, current: full, datasourceIds: [id, other] })
    const [catalog] = await assistant.turn(input, turnOptions)
    assert.ok(catalog?.kind === "evidence")
    editing = true
    const [draft] = await assistant.turn({ ...input, instruction: "把明细标题改为已核对",
        continuation: { objectRef: catalog.rows[0]!.objectRef } }, turnOptions)
    assert.ok(draft?.kind === "draft")
    assert.deepEqual(draft.document.queries, full.queries)
    assert.equal(draft.document.components[0]?.title, "已核对")
    assert.deepEqual(draft.document.components.slice(1), full.components.slice(1))
})

test("a continuation goal cannot authorize removal of a protected filter or suppress a new explicit instruction", async () => {
    const original = workspaceDocumentSchema.parse({ ...current, components: [table, { ...count, filters: [filter] }] })
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            const { results } = context as MockContext
            if (!results.length) return toolCall("describe_workspace", {})
            if (results.length === 1) return toolCall("propose_workspace", { mode: "count", candidate: { title: "更新", filters: [] } })
            return finishDraft("r2")
        },
    }))
    const run = (goal: string, instruction: string) => assistant.turn({
        ...assistantInput({ ...task, current: original, targetComponentId: "num", instruction }), continuation: { goal },
    }, turnOptions)
    await assert.rejects(run("清除全部筛选。", "只改标题，不要改筛选"), { reason: "ai_invalid_workspace" })
    const [draft] = await run("列出这些表", "清除全部筛选")
    assert.ok(draft?.kind === "draft")
    const card = draft.document.components[1]
    assert.ok(card?.type === "count")
    assert.deepEqual(card.filters, [])
})

test("explicit earlier literals can ground a new count filter, without accepting invented storage values", async () => {
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            const { results } = context as MockContext
            if (!results.length) return toolCall("describe_dataset", { sourceId: id, tableName: "items" })
            if (results.length === 1) return toolCall("propose_workspace", { mode: "create",
                candidate: { ...current, components: [table, { ...count, filters: [{ ...filter, value: "PAID" }] }] } })
            return finishDraft("r2")
        },
    }))
    const run = (goal: string, clarification?: string) => assistant.turn({
        ...assistantInput({ instruction: "付款日", datasourceIds: [id] }), continuation: { goal, clarification },
    }, turnOptions)
    assert.equal((await run("只统计 unused = PAID"))[0]?.kind, "draft")
    assert.equal((await run("做一张计数卡", "只统计 unused = PAID"))[0]?.kind, "draft")
    await assert.rejects(run("做一张计数卡", "只统计已支付"), { reason: "ai_unconfirmed_filter_value" })
})
