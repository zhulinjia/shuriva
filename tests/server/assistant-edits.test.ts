import { unavailableExplanation, proposalDocument } from "../fixtures/assistant-input.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { prepareWorkspaceEdit } from "../../server/workspaces/editing/workspace-edit.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { fixtureSchema, fixturePrepareRead, assertClarification, assertDraft, scriptedTurn, assistantInput, finishDraft, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"

const id = randomUUID()
const other = randomUUID()
const schema = fixtureSchema({
    tables: [{ name: "items", columns: ["id", "unused"].map((name) => ({ name, type: "TEXT" })) }],
    warnings: [],
})
const sources = {
    getPublic: (key: string) => ({ id: key, name: key, engine: "sqlite" as const }),
    describe: async () => schema, prepareRead: fixturePrepareRead, isScopeCurrent: () => true,
}
const query = { operation: queryOperation, id: "q", datasourceId: id, table: "items", fields: ["id"], sql: "SELECT id FROM items", inputs: ["unused"] }
const table = { id: "main", type: "table", title: "明细", queryId: "q" }
const count = { id: "num", type: "count", title: "数量", queryId: "q" }
const current = workspaceDocumentSchema.parse({ version: 3, title: "核对", queries: [query], components: [table, count] })
const task = { current, instruction: "添加 unused 等于 open 的筛选", datasourceIds: [id] }
const filter = { field: "unused", operator: "eq", value: "open" }

test("a partial editor cannot filter a query shared with another component", () => {
    const candidate = { operations: [{ type: "query.addFilter", queryId: query.id, filter }] }
    assert.equal(prepareWorkspaceEdit(current, candidate, true), undefined)
    const single = { ...current, components: current.components.slice(0, 1) }
    assert.equal(prepareWorkspaceEdit(single, candidate, true), undefined)
    assert.deepEqual(current.queries[0]?.filters, [])
})

test("projection, sort, fixed filters, controls and card filters need actual field evidence even on the same table", async () => {
    for (const patch of [
        { queries: [{ ...query, fields: ["unused"] }] },
        { queries: [{ ...query, orderBy: { field: "unused", direction: "asc" } }] },
        { queries: [{ ...query, filters: [filter] }] },
        { components: [{ ...table, controls: [{ id: "u", field: "unused", label: "Search", operator: "eq" }] }, count] },
        { components: [table, { ...count, filters: [filter] }] },
    ]) {
        assertClarification(await scriptedTurn(sources, task, "replace", () => ({ ...current, ...patch })))
    }
    const [filtered]=await scriptedTurn(sources, { ...task, targetComponentId: "num" }, "count", () => ({ filters: [filter] }))
    assert.ok(filtered?.kind === "draft" || filtered?.kind === "question", JSON.stringify(filtered))
    const operations = [{ type: "query.replace", query: { id: query.id, datasourceId: id, sql: "SELECT id FROM items WHERE unused = :state", parameters: { state: "open" } } }]
    assertClarification(await scriptedTurn(sources, task, "operations", () => ({ operations })))
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            const { results } = context as MockContext
            if (!results.length) return toolCall("describe_dataset", { sourceId: id, tableName: "items" })
            if (results.length === 1) return toolCall("propose_workspace", { operations })
            return finishDraft("r2")
        },
    }))
    const [block] = await assistant.turn(assistantInput(task), turnOptions)
    assert.ok(block?.kind === "draft")
    assert.match(block.document.queries[0]!.sql!, /unused = :state/)
    assert.deepEqual(block.document.queries[0]!.parameters, { state: "open" })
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
            if (results.length === 1) return toolCall("propose_workspace", { operations: [{ type: "component.update", componentId: "main", changes: { title: "已核对" } }] })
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

test("a typed label cannot authorize removal of a protected filter without the selected option", async () => {
    const original = workspaceDocumentSchema.parse({ ...current, components: [table, { ...count, filters: [filter] }] })
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            const { results } = context as MockContext
            if (!results.length) return toolCall("describe_workspace", {})
            if (results.length === 1) return toolCall("propose_workspace", { operations:[{ type: "component.update", componentId: count.id, changes: { title: "更新", filters: [] } }] })
            return finishDraft("r2")
        },
    }))
    const run = (instruction: string) => assistant.turn(
        assistantInput({ ...task, current: original, targetComponentId: "num", instruction }), turnOptions)
    assertClarification(await run("只改标题，不要改筛选"))
    const confirmation = assertClarification(await run("清除全部筛选"))
    const response = {
        ...assistantInput({ ...task, current: original, targetComponentId: "num", instruction: confirmation.options[0]!.label }),
        continuation: { optionIndex: 0, choices: confirmation.options, choicesRef: confirmation.choicesRef },
    }
    assertClarification(await run(response.instruction))
    const typed = { ...response, continuation: { ...response.continuation, optionIndex: undefined } }
    const [withoutChoice] = await assistant.turn(typed, turnOptions)
    assert.ok(withoutChoice?.kind === "question" || withoutChoice?.kind === "text" && withoutChoice.blocked)
    await assert.rejects(assistant.turn(response, { ...turnOptions, session: "another" }), { reason: "ai_source_scope_changed" })
    await assert.rejects(assistant.turn({ ...response, conversationId: randomUUID() }, turnOptions), { reason: "ai_source_scope_changed" })
    assert.ok(response.editor?.kind === "newDraft")
    await assert.rejects(assistant.turn({ ...response, editor: { ...response.editor, localRevision: 1 } }, turnOptions),
        { reason: "ai_source_scope_changed" })
    const declined = await assistant.turn({ ...response, instruction: confirmation.options[1]!.label,
        continuation: { ...response.continuation, optionIndex: 1 } }, turnOptions)
    assert.equal(declined[0]?.kind, "text")
    assert.equal(declined.some(block => block.kind === "draft"), false)
    const [draft] = await assistant.turn(response, turnOptions)
    assert.ok(draft?.kind === "draft")
    const card = draft.document.components[1]
    assert.ok(card?.type === "count")
    assert.deepEqual(card.filters, [])
})

test("a confirmed table limits evidence without replacing the workspace across clarification turns", async () => {
    const original = workspaceDocumentSchema.parse({ ...current, queries: [{ ...query, datasourceId: other, sql: "SELECT id FROM items WHERE unused = :private", parameters: { private: "open" } }],
        components: [{ ...table, title: "private-title", columns: [{ field: "id", hint: "private-hint" }] }] })
    const input = assistantInput({ current: original, instruction: "查看来源结构", datasourceIds: [id, other] })
    const goal = "在原表上方增加两块统计"
    const description = toolCall("describe_dataset", { sourceId: id, tableName: "items" })
    const queryOp = { type: "query.add", query: { id: query.id, datasourceId: id, sql: query.sql } }
    const tableOp = { type: "component.add", component: { ...table,
        pageFilters: [{ id: "byId", field: "id", label: "标识", operator: "eq" }] } }
    const cardOp = { type: "component.add", component: { ...count, pageFilters: [{ ref: "byId", field: "id" }] } }
    let operations: object[] = [queryOp, tableOp, cardOp]
    let observed = true
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(raw, options) {
            if (options.finishMode === "explanation") return unavailableExplanation(raw, options)
            const ctx = raw as MockContext & { instruction: string; current: boolean; dialogue?: { user: string }[] }
            const last = ctx.results.at(-1)
            if (ctx.instruction === input.instruction) {
                return last ? { kind: "finish", blocks: [{ kind: "evidence", ref: last.ref }] } : description
            }
            assert.ok(ctx.current)
            // The repair payload may include the exact source ID that this model
            // just submitted. No server-projected data may name the other source.
            const { submitted, ...projected } = raw as Record<string, unknown>
            assert.ok(!JSON.stringify(projected).includes(other))
            if (JSON.stringify(submitted)?.includes(other)) assert.ok(JSON.stringify(operations).includes(other))
            assert.doesNotMatch(JSON.stringify(raw), /private-title|private-hint|"open"/)
            if (ctx.instruction === "选表后确认单位") {
                if (!last) return description
                if (!("validation" in ctx)) return { kind: "finish", blocks: [{ kind: "question", text: "ignored", options: ["分"] }] }
                assert.ok(!JSON.stringify(ctx).includes("ignored"))
                return { kind: "finish", blocks: [{ kind: "question", text: "金额是否按分显示？" }] }
            }
            if (!last) return toolCall("describe_workspace", {})
            if (last.tool === "describe_workspace" && observed) return description
            if (ctx.instruction === goal || ctx.instruction === "全部记录") {
                return { kind: "finish", blocks: [{ kind: "question", text: "请补充统计口径" }] }
            }
            if (ctx.dialogue) {
                assert.ok(ctx.dialogue.some(turn => turn.user === goal))
                assert.ok(ctx.dialogue.some(turn => turn.user === "全部记录"))
                if (!observed) assert.partialDeepStrictEqual(ctx, { knownDatasets: [{ sourceId: id, tableName: "items" }] })
            } else assert.ok(!observed && !("knownDatasets" in ctx))
            return toolCall("propose_workspace", { placement: "start", operations })
        },
    }))
    const [schema] = await assistant.turn(input, turnOptions)
    assert.ok(schema?.kind === "evidence" && schema.objectRef)
    const objectRef = schema.objectRef
    const conversationId = randomUUID()
    let dialogueRef: string | undefined
    const run = (instruction: string) => assistant.turn({
        ...input, requestId: randomUUID(), instruction, conversationId, dialogueRef, continuation: { objectRef },
    }, { ...turnOptions, onDialogue(value) { dialogueRef = value } })
    assert.equal((await run("选表后确认单位"))[0]?.kind, "question")
    assert.equal((await run(goal))[0]?.kind, "question")
    assert.equal((await run("全部记录"))[0]?.kind, "question")
    const complete = () => run("按原值展示")
    const [draft] = await complete()
    assert.ok(draft?.kind === "draft" && draft.mode === "edit" && draft.document.version === 3)
    const [list, card, untouched] = draft.document.components
    assert.deepEqual(untouched, original.components[0])
    assert.deepEqual(draft.document.queries[0], original.queries[0])
    assert.ok(list?.type === "table" && card?.type === "count")
    assert.notEqual(list.id, table.id)
    assert.notEqual(card.queryId, query.id)
    assert.deepEqual(card.pageFilters, list.pageFilters)
    assert.equal(list.queryId, card.queryId)
    assert.equal(draft.document.queries.find((q) => q.id === card.queryId)?.datasourceId, id)
    observed = false
    // The same dialogue may reuse the projected fields. The selected table
    // alone cannot supply that evidence in a fresh conversation.
    const reused = assertDraft(await complete())
    assert.deepEqual(reused.queries[0], original.queries[0])
    assert.equal(reused.queries[1]?.datasourceId, id)
    assertClarification(await assistant.turn({ ...input, requestId: randomUUID(), instruction: "按原值展示",
        conversationId: randomUUID(), continuation: { objectRef } }, turnOptions))
    observed = true
    for (const attempt of [
        [tableOp], [{ ...queryOp, query: { ...query, datasourceId: other } }, tableOp],
        [queryOp, { ...tableOp, beforeId: "main" }], [queryOp, tableOp, { type: "component.remove", componentId: "main" }],
        [queryOp, tableOp, { type: "layout.patch", nodeId: "hidden", changes: { weight: 2 } }],
    ]) {
        operations = attempt
        const refused = await complete()
        assert.ok(refused[0]?.kind === "question" || refused[0]?.kind === "text" && refused[0].blocked)
        assert.ok(!refused.some(block => block.kind === "draft"))
    }
})

test("a new count filter preserves the submitted code across different continuation wording", async () => {
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            const { results } = context as MockContext
            if (!results.length) return toolCall("describe_dataset", { sourceId: id, tableName: "items" })
            if (results.length === 1) return toolCall("propose_workspace", { create: proposalDocument({ ...current, queries: [{ id: query.id, datasourceId: id, sql: query.sql, inputs: query.inputs }], components: [table, { ...count, filters: [{ ...filter, value: "PAID" }] }] }) })
            return finishDraft("r2")
        },
    }))
    const run = (...conditions: string[]) => assistant.turn(
        assistantInput({ instruction: [...conditions, "付款日"].join("\n"), datasourceIds: [id] }), turnOptions)
    assert.equal((await run("只统计 unused = PAID"))[0]?.kind, "draft")
    assert.equal((await run("做一张计数卡", "只统计 unused = PAID"))[0]?.kind, "draft")
    const card = assertDraft(await run("做一张计数卡", "只统计已支付")).components[1]
    assert.ok(card?.type === "count")
    assert.deepEqual(card.filters, [{ ...filter, value: "PAID" }])
})

test("incremental queries require evidence, preserve private settings and retire only deleted owners", async () => {
    const original = workspaceDocumentSchema.parse({
        ...current, queries: [{ ...query, sql: "SELECT id FROM items WHERE unused = :private", parameters: { private: "open" } }],
        components: [{ ...table, columns: [{ field: "id", hint: "private" }] }, { ...count, filters: [filter] }],
    })
    const run = (operations: object[]) => scriptedTurn(sources, { ...task, current: original,
        instruction: "调整组件，保留其余组件的原始设置" }, "operations", (input) => {
        assert.doesNotMatch(JSON.stringify(input), /"hint":"private"|"value":"open"/)
        assert.match(JSON.stringify(input), /"private":"open"/)
        return { operations }
    })
    const add = { type: "component.add", component: { ...table, id: "extra", queryId: "other" }, beforeId: "main" }
    const addQuery = { type: "query.add", query: { ...query, id: "other" } }
    for (const changes of [{ fields: ["unknown"] }, { datasourceId: other }, { table: "another" }]) {
        assertClarification(await run([{ ...addQuery, query: { ...addQuery.query, ...changes } }, add]))
    }
    const expanded = assertDraft(await run([{ ...add, component: { ...add.component, queryId: query.id } }]))
    assert.deepEqual(expanded.components.slice(1), original.components)
    assert.deepEqual(expanded.queries[0], original.queries[0])
    const remove = { type: "component.remove", componentId: "num" }
    assert.deepEqual(assertDraft(await run([remove])), { ...original, components: [original.components[0]] })
    assertClarification(await run([remove, addQuery, add]))
})
