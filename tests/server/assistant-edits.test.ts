import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { prepareWorkspaceEdit } from "../../server/ai/workspace-edit.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assertClarification, assertDraft, scriptedTurn, assistantInput, finishDraft, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"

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

test("a partial editor cannot filter a query shared with another component", () => {
    const candidate = { operations: [{ type: "query.addFilter", queryId: query.id, filter }] }
    assert.equal(prepareWorkspaceEdit(current, candidate, true), undefined)
    const single = { ...current, components: current.components.slice(0, 1) }
    assert.deepEqual(prepareWorkspaceEdit(single, candidate, true)?.document.queries[0]?.filters, [filter])
    assert.deepEqual(current.queries[0]?.filters, [])
})

test("projection, sort, fixed filters, controls and card filters need actual field evidence even on the same table", async () => {
    for (const patch of [
        { queries: [{ ...query, fields: ["unused"] }] },
        { queries: [{ ...query, orderBy: { field: "unused", direction: "asc" } }] },
        { queries: [{ ...query, filters: [filter] }] },
        { components: [{ ...table, controls: [{ id: "u", field: "unused", label: "Search", operator: "eq", valueType: "text" }] }, count] },
        { components: [table, { ...count, filters: [filter] }] },
    ]) {
        assertClarification(await scriptedTurn(sources, task, "replace", () => ({ ...current, ...patch })))
    }
    assertClarification(await scriptedTurn(sources, { ...task, targetComponentId: "num" }, "count", () => ({ filters: [filter] })))
    const operations = [{ type: "query.addFilter", queryId: query.id, filter }]
    assertClarification(await scriptedTurn(sources, task, "operations", () => ({ operations })))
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
    assertClarification(await run("清除全部筛选。", "只改标题，不要改筛选"))
    const confirmation = assertClarification(await run("列出这些表", "清除全部筛选"))
    const response = {
        ...assistantInput({ ...task, current: original, targetComponentId: "num", instruction: confirmation.options[0]!.label }),
        continuation: { goal: "清除全部筛选", choices: confirmation.options, choicesRef: confirmation.choicesRef },
    }
    assertClarification(await run("清除全部筛选", response.instruction))
    await assert.rejects(assistant.turn(response, { ...turnOptions, session: "another" }), { reason: "ai_source_scope_changed" })
    await assert.rejects(assistant.turn({ ...response, conversationId: randomUUID() }, turnOptions), { reason: "ai_source_scope_changed" })
    assert.ok(response.editor?.kind === "newDraft")
    await assert.rejects(assistant.turn({ ...response, editor: { ...response.editor, localRevision: 1 } }, turnOptions),
        { reason: "ai_source_scope_changed" })
    const declined = await assistant.turn({ ...response, instruction: confirmation.options[1]!.label }, turnOptions)
    assert.equal(declined[0]?.kind, "text")
    assert.equal(declined.some(block => block.kind === "draft"), false)
    const [draft] = await assistant.turn(response, turnOptions)
    assert.ok(draft?.kind === "draft")
    const card = draft.document.components[1]
    assert.ok(card?.type === "count")
    assert.deepEqual(card.filters, [])
})

test("a confirmed table limits evidence without replacing the workspace across clarification turns", async () => {
    const original = workspaceDocumentSchema.parse({ ...current, queries: [{ ...query, datasourceId: other, filters: [filter] }],
        components: [{ ...table, title: "private-title", columns: [{ field: "id", hint: "private-hint" }] }] })
    const input = assistantInput({ current: original, instruction: "查看来源结构", datasourceIds: [id, other] })
    const goal = "在原表上方增加两块统计"
    const description = toolCall("describe_dataset", { sourceId: id, tableName: "items" })
    const queryOp = { type: "query.add", query }
    const tableOp = { type: "component.add", component: { ...table,
        pageFilters: [{ id: "byId", field: "id", label: "标识", operator: "eq", valueType: "text" }] } }
    const cardOp = { type: "component.add", component: { ...count, pageFilters: tableOp.component.pageFilters } }
    let operations: object[] = [queryOp, tableOp, cardOp]
    let observed = true
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(raw) {
            const ctx = raw as MockContext & { instruction: string; current: boolean; goal?: string; clarification?: string }
            const last = ctx.results.at(-1)
            if (ctx.instruction === input.instruction) {
                return last ? { kind: "finish", blocks: [{ kind: "evidence", ref: last.ref }] } : description
            }
            assert.ok(ctx.current)
            assert.ok(!JSON.stringify(raw).includes(other))
            assert.doesNotMatch(JSON.stringify(raw), /private-title|private-hint|"open"/)
            if (ctx.instruction === "选表后确认单位") {
                if (!last) return description
                if (!("missingStep" in ctx)) return { kind: "finish", blocks: [{ kind: "question", text: "ignored", options: ["分"] }] }
                assert.ok(!JSON.stringify(ctx).includes("ignored"))
                return { kind: "finish", blocks: [{ kind: "question", text: "金额是否按分显示？" }] }
            }
            if (!last) return toolCall("describe_workspace", {})
            if (last.tool === "describe_workspace" && observed) return description
            if (ctx.instruction === goal || !ctx.clarification) {
                return { kind: "finish", blocks: [{ kind: "question", text: "请补充统计口径" }] }
            }
            assert.equal(ctx.goal, goal)
            assert.equal(ctx.clarification, "全部记录")
            return toolCall("propose_workspace", { mode: "operations", presentation: "live", candidate: { placement: "start", operations } })
        },
    }))
    const [schema] = await assistant.turn(input, turnOptions)
    assert.ok(schema?.kind === "evidence" && schema.objectRef)
    const objectRef = schema.objectRef
    const run = (instruction: string, clarification?: string) => assistant.turn({
        ...input, requestId: randomUUID(), instruction, continuation: { objectRef, goal: instruction === goal ? undefined : goal, clarification },
    }, turnOptions)
    assert.equal((await run("选表后确认单位"))[0]?.kind, "question")
    assert.equal((await run(goal))[0]?.kind, "question")
    assert.equal((await run("全部记录"))[0]?.kind, "question")
    const complete = () => run("按原值展示", "全部记录")
    const [draft] = await complete()
    assert.ok(draft?.kind === "draft" && draft.mode === "edit" && draft.document.version === 2)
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
    assertClarification(await complete())
    observed = true
    for (const attempt of [
        [tableOp], [{ ...queryOp, query: { ...query, datasourceId: other } }, tableOp],
        [queryOp, { ...tableOp, beforeId: "main" }], [queryOp, tableOp, { type: "component.remove", componentId: "main" }],
        [queryOp, tableOp, { type: "layout.update", componentId: "hidden", width: "half" }],
    ]) {
        operations = attempt
        assertClarification(await complete())
    }
})

test("a new count filter preserves the submitted code across different continuation wording", async () => {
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
    const card = assertDraft(await run("做一张计数卡", "只统计已支付")).components[1]
    assert.ok(card?.type === "count")
    assert.deepEqual(card.filters, [{ ...filter, value: "PAID" }])
})

test("incremental queries require evidence, preserve private settings and retire only deleted owners", async () => {
    const original = workspaceDocumentSchema.parse({
        ...current, queries: [{ ...query, filters: [filter] }],
        components: [{ ...table, columns: [{ field: "id", hint: "private" }] }, { ...count, filters: [filter] }],
    })
    const run = (operations: object[]) => scriptedTurn(sources, { ...task, current: original,
        instruction: "调整组件，保留其余组件的原始设置" }, "operations", (input) => {
        assert.doesNotMatch(JSON.stringify(input), /private|"open"/)
        return { operations }
    })
    const add = { type: "component.add", component: { ...table, id: "extra", queryId: "other" }, beforeId: "main" }
    const addQuery = { type: "query.add", query: { ...query, id: "other" } }
    for (const changes of [{ fields: ["unknown"] }, { datasourceId: other }, { table: "another" }]) {
        assertClarification(await run([{ ...addQuery, query: { ...addQuery.query, ...changes } }, add]))
    }
    const expanded = assertDraft(await run([addQuery, add]))
    assert.deepEqual(expanded.components.slice(1), original.components)
    assert.deepEqual(expanded.queries[0], original.queries[0])
    const remove = { type: "component.remove", componentId: "num" }
    assert.deepEqual(assertDraft(await run([remove])), { ...original, components: [original.components[0]] })
    assertClarification(await run([remove, addQuery, add]))
})
