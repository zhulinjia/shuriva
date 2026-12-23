import { assertClarification, assertDraft, scriptedTurn, assistantInput, scriptedDraft, turnOptions, toolCall } from "../fixtures/assistant-input.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { projectTarget, restoreTarget } from "../../server/ai/targeted-edit.js"
import { ConfiguredWorkspaceModel } from "../../server/ai/provider.js"
import { AI_PROVIDER_PRESETS } from "../../shared/ai-settings.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"

const id = randomUUID()
const sources = {
    getPublic: () => ({ id, name: "Source", engine: "sqlite" as const }),
    describe: async () => ({
        tables: [{ name: "orders", kind: "table" as const, columns: [{ name: "status", type: "TEXT" }, { name: "id", type: "INTEGER", primaryKeyPosition: 1 }] }],
        warnings: [],
        preferences: emptyDatasourcePreferences(),
    }),
    isScopeCurrent: () => true,
}
const original = workspaceDocumentSchema.parse({
    version: 2,
    title: "Overview",
    queries: [{
        id: "orders", datasourceId: id, table: "orders", fields: ["id", "status"],
        filters: [{ field: "status", operator: "ne", value: "private-value" }],
    }],
    components: [
        { type: "table", id: "list", title: "列表", queryId: "orders" },
        { type: "count", id: "total", title: "总数", queryId: "orders" },
    ],
})
const rename = { operations: [{ type: "workspace.rename", title: "Sales" }] }
const addFilter = { type: "query.addFilter", queryId: "orders", filter: { field: "id", operator: "eq", value: 12 } }
const input = { current: original, datasourceIds: [id], instruction: "Only change the title to Sales." }

function edit(instruction: string, output: unknown, targetComponentId?: string) {
    return scriptedTurn(sources, { ...input, instruction, targetComponentId }, targetComponentId ? "count" : "operations", () => output)
}

test("table appearance edits reuse a masked workspace, merge by output field and never change read semantics", async () => {
    const columns = [{ field: "status", label: "订单状态", format: "badge" }, { field: "id", label: "编号" }]
    const operation = { type: "table.columns", componentId: "list", columns }
    const inspect = toolCall("describe_workspace", {})
    const submit = toolCall("propose_workspace", { mode: "operations", presentation: "live", candidate: { operations: [operation] } })
    const steps = [inspect, toolCall("list_workspace_capabilities", { category: "component" }), inspect, submit]
    const sent: string[] = []
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            sent.push(JSON.stringify(context))
            return steps.shift()
        },
    }))
    const [draft] = await assistant.turn(assistantInput({ ...input, instruction: "把列标题翻成中文，状态用不同颜色标记" }), turnOptions)
    assert.ok(draft?.kind === "draft" && draft.mode === "edit" && draft.presentation === "live")
    assert.equal(sent.length, 4, "the first accepted live edit must end the turn without another model decision")
    assert.doesNotMatch(sent.join(""), /private-value/)
    assert.deepEqual(JSON.parse(sent[3]!).reuse, { tool: "describe_workspace", ref: "r1" })
    assert.deepEqual(draft.document.queries, original.queries)
    assert.deepEqual(draft.document.components, [{ ...original.components[0], columns }, original.components[1]])
    const renamed = await scriptedDraft(sources, { ...input, instruction: "状态改名为进度", current: draft.document }, "operations",
        () => ({ operations: [{ ...operation, columns: [{ field: "status", label: "进度" }] }] }))
    assert.deepEqual(renamed.components[0], { ...original.components[0], columns: [{ ...columns[0], label: "进度" }, columns[1]] })
    assert.deepEqual(renamed.queries, original.queries)
    assert.equal("columns" in original.components[0]!, false)
    for (const change of [
        { componentId: "total" }, { componentId: "missing" }, { columns: [columns[0], columns[0]] },
        { columns: [{ field: "unknown", label: "名称" }] }, { columns: [{ field: "status", format: "html" }] },
        { columns: [{ field: "status", format: "badge", style: "color:red" }] }, { columns: [{ field: "id" }] },
        { queryId: "orders" }, { filters: [] },
    ]) assertClarification(await edit("修改表格显示", { operations: [{ ...operation, ...change }] }))
    assertClarification(await edit("修改表格显示", { operations: [operation, addFilter] }))
})

test("a live edit can add a verified missing field and format it without another model decision", async () => {
    const current = structuredClone(original)
    current.queries[0]!.fields = ["id"]
    const candidate = {
        ...original,
        queries: [{ ...original.queries[0], filters: [] }],
        components: [{ ...original.components[0], columns: [
            { field: "id", label: "编号" }, { field: "status", label: "状态", format: "badge" },
        ] }, original.components[1]],
    }
    const submit = toolCall("propose_workspace", { mode: "replace", presentation: "live", candidate })
    // The added field must be established from current metadata, including when it was not used in filters.
    current.queries[0]!.filters = []
    const inspect = toolCall("describe_dataset", { sourceId: id, tableName: "orders" })
    const run = (steps: unknown[]) => new WorkspaceAssistant(sources, () => ({
        async request() {
            assert.ok(steps.length, "no extra model confirmation")
            return steps.shift()
        },
    })).turn(assistantInput({ ...input, current, instruction: "显示状态并用标签区分，表头用中文" }), turnOptions)
    assertClarification(await run([submit, { kind: "finish", blocks: [{ kind: "question", text: "需要核实哪张表？", options: [] }] }]))
    const repaired = assertDraft(await run([submit, toolCall("replan", {}), inspect, submit]))
    assert.deepEqual(repaired.queries[0]?.fields, ["id", "status"])
    const [draft] = await run([inspect, submit])
    assert.ok(draft?.kind === "draft" && draft.mode === "edit" && draft.presentation === "live")
    assert.deepEqual(draft.document.queries[0]?.fields, ["id", "status"])
    assert.deepEqual(draft.document.components[0], candidate.components[0])
    assert.deepEqual(current.queries[0]!.fields, ["id"])
})

test("appending a column is explicit, scoped to the observed table and preserves all other query settings", async () => {
    const current = structuredClone(original)
    assert.ok(current.version === 2 && original.version === 2)
    current.components = current.components.slice(0, 1)
    const query = current.queries[0]!
    query.fields = ["id"]
    query.orderBy = { field: "id", direction: "desc" }
    const inspect = toolCall("describe_dataset", { sourceId: id, tableName: "orders" })
    const columns = [{ field: "status", label: "进度", format: "badge" }]
    const operation = { type: "table.columns", componentId: "list", appendFields: ["status"], columns }
    const run = (steps: unknown[], patch: object = {}, planned = false) => {
        steps.push(toolCall("propose_workspace", {
            mode: "operations", presentation: "live", candidate: { operations: [{ ...operation, ...patch }] },
        }))
        return new WorkspaceAssistant(sources, () => ({
            ...(planned && { async planEdit() {
                return toolCall("plan_workspace", { actions: [{ kind: "update", targetId: "list", aspect: "appendFields" }] })
            } }),
            async request(context) {
                assert.doesNotMatch(JSON.stringify(context), /private-value/)
                return steps.shift()
            },
        })).turn(assistantInput({ ...input, current, instruction: "把进度也加上，用不同颜色标记" }), turnOptions)
    }
    assertClarification(await run([]))
    const [draft] = await run([inspect])
    assert.ok(draft?.kind === "draft" && draft.presentation === "live")
    assert.deepEqual(draft.document.queries, [{ ...query, fields: ["id", "status"] }])
    assert.deepEqual(draft.document.components, [{ ...current.components[0], columns }])
    assert.deepEqual((await run([inspect], {}, true))[0], draft)
    assertClarification(await run([], {}, true))
    assert.deepEqual(query.fields, ["id"])
    assertClarification(await run([inspect], { columns: [...columns, { field: "id", hidden: true }] }, true))

    for (const patch of [
        { appendFields: ["id"] }, { appendFields: ["status", "status"] },
        { appendFields: ["absent"], columns: [{ field: "absent", label: "意外" }] },
        { columns: [{ field: "id", label: "编号" }] },
    ]) assertClarification(await run([inspect], patch))
    query.distinct = true
    assertClarification(await run([inspect]))
    delete query.distinct
    current.components.push(structuredClone(original.components[1]!))
    const [withCount] = await run([inspect])
    assert.ok(withCount?.kind === "draft")
    const list = withCount.document.components.find(c => c.id === "list")
    assert.ok(list?.type === "table")
    assert.deepEqual(withCount.document.queries.find(q => q.id === list.queryId), {
        ...query, id: list.queryId, fields: ["id", "status"],
    })
    assert.deepEqual(withCount.document.components[1], current.components[1])
    current.components.pop()
    current.queries.push({ ...query, id: "row" })
    current.components.push({
        type: "detail", id: "detail", title: "详情", queryId: "row", rowFrom: { componentId: "list", keyField: "id" },
    })
    const [appearance] = await run([inspect], { appendFields: undefined, columns: [{ field: "id", label: "编号" }] })
    assert.ok(appearance?.kind === "draft")
    assert.deepEqual(appearance.document.queries, current.queries)
    const [withDetail] = await run([inspect])
    assert.ok(withDetail?.kind === "draft")
    assert.deepEqual(withDetail.document.queries, [{ ...query, fields: ["id", "status"] }, current.queries[1]])
    assert.deepEqual(withDetail.document.components, [{ ...current.components[0], columns }, current.components[1]])
})

test("title edits enforce operation shape and component scope without interpreting the wording", async () => {
    const title = "只把工作台标题改为 Sales"
    assert.deepEqual(assertDraft(await edit(title, rename)), { ...original, title: "Sales" })
    assertClarification(await edit(title, { operations: [...rename.operations, addFilter] }))
    assertClarification(await edit(title, { ...rename, queries: [] }))
    assertClarification(await edit(title, { operations: [{ type: "workspace.remove" }] }))
    const expected = structuredClone(original)
    expected.components[0]!.title = "销售清单"
    const renameComponent = (componentId: string) => ({ operations: [{ type: "component.rename", componentId, title: "销售清单" }] })
    assert.deepEqual(assertDraft(await edit("把列表标题改为销售清单", renameComponent("list"))), expected)
    assertClarification(await edit("把列表标题改为销售清单", renameComponent("total"), "total"))
    const submitted = { title: "订单", filters: [addFilter.filter] }
    const card = assertDraft(await edit("只改标题", submitted, "total"))
    assert.deepEqual(card.components, [original.components[0], { ...original.components[1], ...submitted }])
    assert.deepEqual(card.queries, original.queries)
    for (const instruction of [input.instruction, "只把工作台标题改为订单概览，筛选保持不变", "修改标题，并保留已有字段"]) {
        assertClarification(await edit(instruction, { ...rename, queries: [] }))
    }
    const changed = await scriptedDraft(sources, { ...input, instruction: "修改工作台标题，同时移除表格的编号字段" },
        "replace", (masked) => {
            const document = masked as typeof original
            document.queries[0]!.fields = ["status"]
            return { ...document, title: "Sales" }
        })
    assert.equal(changed.queries[0]!.fields.length, 1)
    assert.equal(original.queries[0]!.fields.length, 2)
})

test("a model can select a named component or ask about ambiguous titles without generating a draft", async () => {
    const current = structuredClone(original)
    current.components[0]!.title = "订单明细"
    const run = (instruction: string, output: unknown) =>
        scriptedTurn(sources, { ...input, current, instruction }, "operations", () => output)
    for (const [instruction, componentId, title] of [
        ["把表格标题改为销售明细", "list", "销售明细"],
        ["把计数卡标题改为销售总数", "total", "销售总数"],
        ["把工作台中订单明细的标题改为销售明细", "list", "销售明细"],
    ] as const) {
        const operations = [{ type: "component.rename", componentId, title }]
        const expected = structuredClone(current)
        expected.components.find((component) => component.id === componentId)!.title = title
        assert.deepEqual(assertDraft(await run(instruction, { operations })), expected)
        assertClarification(await run(instruction, { operations: [...operations, ...rename.operations] }))
    }
    const multiple = workspaceDocumentSchema.parse({
        ...current,
        components: [...current.components, { ...current.components[0], id: "more" }],
    })
    let calls = 0
    const generator = new WorkspaceAssistant(sources, () => ({
        request: async () => {
            calls++
            return { kind: "finish", blocks: [{ kind: "question", text: "想改哪一张表？" }] }
        },
    }))
    for (const instruction of ["把表格标题改为销售明细", "把工作台中订单明细的标题改为销售明细", "把组件标题改为销售明细"]) {
        const blocks = await generator.turn(assistantInput({ ...input, current: multiple, instruction }), turnOptions)
        const first = blocks[0]
        assert.ok(first?.kind === "question" && first.choicesRef)
        assert.deepEqual(blocks, [{ kind: "question", text: "想改哪一张表？", options: [], choicesRef: first.choicesRef }])
    }
    assert.equal(calls, 3)
    for (const instruction of ["只改标题", "把工作台标题改为 Sales"]) {
        assert.deepEqual(assertDraft(await run(instruction, rename)), { ...current, title: "Sales" })
    }
})

test("in-place changes to projected nested fields cannot mutate the server's comparison baseline", () => {
    const full = structuredClone(original)
    const target = projectTarget(full, "list")
    target.document.queries[0]!.filters[0]!.value = "changed"
    target.document.components[0]!.title = "changed"
    assert.deepEqual(full, original)
    const result = restoreTarget(target, { kind: "draft", mode: "edit", document: target.document })
    assert.ok(result.kind === "question" && result.text.includes("共享查询"))
})

test("a selected table can edit its exclusive query, never a shared one or an owner outside the projection", async () => {
    const instruction = "新增固定筛选 id 等于 12"
    const task = { ...input, instruction, targetComponentId: "list" }
    const isolated = { ...original, components: original.components.slice(0, 1) }
    const changed = await scriptedDraft(sources, { ...task, current: isolated }, "operations", () => ({ operations: [addFilter] }))
    assert.deepEqual(changed.queries[0]!.filters, [...original.queries[0]!.filters, addFilter.filter])
    const run = (operations: object[]) => {
        const assistant = new WorkspaceAssistant(sources, () => ({
            async request(context) {
                assert.doesNotMatch(JSON.stringify(context), /private-value|Overview|总数/)
                if (!(context as { results: object[] }).results.length) return toolCall("describe_workspace", {})
                return toolCall("propose_workspace", { mode: "operations", presentation: "live", candidate: { operations } })
            },
        }))
        return assistant.turn(assistantInput(task), turnOptions)
    }
    const [shared] = await run([addFilter])
    assert.ok(shared?.kind === "question" && shared.text.includes("共享查询"))
    const [page] = await run(rename.operations)
    assert.ok(page?.kind === "question" && page.text.includes("选中"))
    const [sibling] = await run([{ type: "component.rename", componentId: "total", title: "另一组件" }])
    assert.ok(sibling?.kind === "question" && sibling.text.includes("选中"))
    assert.equal(original.queries[0]!.filters.length, 1)
})

test("chart, metric and row-detail targets keep protected fields, ownership and sibling identities", async () => {
    const current = workspaceDocumentSchema.parse({ ...original, components: [...original.components,
        { id: "trend", type: "chart", chartType: "bar", title: "趋势", xField: "status", yField: "id", queryId: "orders" },
        { id: "number", type: "metric", title: "指标", field: "id", queryId: "orders" },
        { id: "selected", type: "detail", title: "选中行", queryId: "orders", rowFrom: { componentId: "list", keyField: "id" } },
    ] })
    for (const targetComponentId of ["trend", "number", "selected"]) {
        const task = { ...input, current, targetComponentId, instruction: "把这块标题改为我的数据" }
        const edited = await scriptedDraft(sources, task, "operations", observation => {
            assert.doesNotMatch(JSON.stringify(observation), /Overview|private-value|列表|总数|rowFrom/)
            return { operations: [{ type: "component.rename", componentId: targetComponentId, title: "我的数据" }] }
        })
        assert.deepEqual(edited, { ...current, components: current.components.map(c =>
            c.id === targetComponentId ? { ...c, title: "我的数据" } : c) })
    }
})

test("append filter preserves protected values and validates fields, target IDs and types", async () => {
    const instruction = "新增固定筛选 id 等于 12"
    const expected = structuredClone(original)
    expected.queries[0]!.filters.push({ ...addFilter.filter, operator: "eq" })
    assert.deepEqual(assertDraft(await edit(instruction, { operations: [addFilter] })), expected)
    for (const invalid of [
        { ...addFilter, queryId: "unknown" },
        { ...addFilter, filter: { ...addFilter.filter, field: "absent" } },
        { ...addFilter, filter: { ...addFilter.filter, value: "abc" } },
    ]) {
        assertClarification(await edit(instruction, { operations: [invalid] }))
    }
    assert.equal(original.queries[0]!.filters.length, 1)
})

test("a complete native tool edit is terminal before a second proposal can override it", async (t) => {
    const events: string[] = []
    const calls = [rename, { operations: [addFilter] }]
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        const body = JSON.parse(String(init.body))
        if (body.tools[0].function.name === "plan_workspace") {
            return Response.json(chatToolReply({ actions: [{ kind: "workspace", aspect: "title" }] }, "plan_workspace"))
        }
        return Response.json(chatToolReply({ mode: "operations", candidate: calls.shift() }, "propose_workspace"))
    })
    const preset = AI_PROVIDER_PRESETS.openai
    const assistant = new WorkspaceAssistant(sources, () => new ConfiguredWorkspaceModel({
        provider: "openai", baseUrl: preset.baseUrl, model: preset.defaultModel, apiKey: "fixture",
    }))
    const [block] = await assistant.turn(assistantInput(input), { ...turnOptions, onToolEvent: ({ code }) => events.push(code) })
    assert.ok(block?.kind === "draft" && block.mode === "edit")
    assert.deepEqual(block.document, { ...original, title: "Sales" })
    assert.deepEqual(events, ["ok"])
    assert.equal(calls.length, 1)
})

test("custom services choose an operation or inspect the masked workspace before a complete edit", async (t) => {
    const replies = [toolCall("propose_workspace", { mode: "operations", candidate: rename }),
        toolCall("describe_workspace", {}), null]
    t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
        const text = String(init?.body)
        assert.ok(!text.includes("private-value"))
        const request = JSON.parse(text)
        assert.equal(request.tools[0].function.name, "assistant_step")
        const { purpose, results, editPlan, components } = JSON.parse(request.messages[1].content)
        const plan = { actions: [{ kind: "workspace", aspect: "title" }] }
        if (purpose === "edit_plan") {
            assert.ok(components.length && !("columns" in components[0]))
            return Response.json(chatToolReply(toolCall("plan_workspace", plan), "assistant_step"))
        }
        assert.deepEqual(editPlan, plan)
        const reply = replies.shift() ?? toolCall("propose_workspace", {
            mode: "replace", candidate: { ...results[0].data, title: "Sales" },
        })
        return Response.json(chatToolReply(reply, "assistant_step"))
    })
    const assistant = new WorkspaceAssistant(sources, () => new ConfiguredWorkspaceModel({
        provider: "custom", baseUrl: "https://example.test/v1", model: "test", apiKey: "fixture",
    }))
    for (let i = 0; i < 2; i++) {
        const blocks = await assistant.turn(assistantInput(input), turnOptions)
        assert.deepEqual(blocks, [{ kind: "draft", mode: "edit", document: { ...original, title: "Sales" } }])
    }
    assert.equal(replies.length, 0)
})
