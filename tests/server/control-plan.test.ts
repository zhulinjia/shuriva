import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { redactFilters, restoreFilters } from "../../server/ai/workspace-filter-values.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { assertClarification, assertDraft, assistantInput, finishDraft, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const target = { sourceId, tableName: "orders" }
const columns = [
    { name: "id", type: "varchar(32)" }, { name: "order_no", type: "bigint" },
    { name: "stage", type: "enum", enumValues: ["private-stage", "open"] }, { name: "token", type: "uuid" },
    { name: "received", type: "timestamp with time zone" }, { name: "payload", type: "jsonb" },
]
const fields = columns.map(c => c.name)
const table = { id: "orders", type: "table", queryId: "q", title: "订单" }
const base = { version: 2, title: "订单管理", queries: [{ id: "q", datasourceId: sourceId, table: "orders", fields }] }
const instruction = "创建一个订单管理工作台，可以搜索订单号，按订单状态筛选。"
const describe = toolCall("describe_dataset", target)

function create(controls: object[], extra?: object) {
    return toolCall("propose_workspace", { mode: "create", presentation: "live", candidate: {
        ...base, components: [{ ...table, controls, ...extra }],
    } })
}

function edit(controls: object[]) {
    return toolCall("propose_workspace", { mode: "operations", presentation: "live", candidate: {
        operations: [{ type: "component.update", componentId: "orders", changes: { controls } }],
    } })
}

async function turn(step: object, current?: WorkspaceDocument, message = instruction, approve = false) {
    const steps = [...(current ? [toolCall("describe_workspace", {})] : []), describe, step]
    const contexts: string[] = []
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id: sourceId, name: "orders", engine: "postgresql" }),
        isScopeCurrent: () => true,
        describe: async () => ({ tables: [{ name: "orders", columns }], preferences: emptyDatasourcePreferences(), warnings: [] }),
    }, () => ({
        async planEdit(context) {
            contexts.push(JSON.stringify(context))
            return toolCall("plan_workspace", { actions: [{ kind: "update", targetId: "orders", aspect: "controls" }] })
        },
        async request(context) {
            contexts.push(JSON.stringify(context))
            return steps.shift() ?? finishDraft((context as MockContext).results.at(-1)!.ref)
        },
    }))
    const input = assistantInput({ instruction: message, current, datasourceIds: [sourceId] })
    let result = await assistant.turn(input, turnOptions)
    if (approve) {
        const question = assertClarification(result)
        assert.doesNotMatch(JSON.stringify(result), /private-default/)
        assert.match(question.text, /已保存/)
        steps.push(toolCall("describe_workspace", {}), describe, step)
        result = await assistant.turn({ ...input, requestId: randomUUID(), instruction: question.options[0]!.label,
            continuation: { goal: message, choices: question.options, choicesRef: question.choicesRef } }, turnOptions)
    }
    assert.doesNotMatch(contexts.join(" "), /private-stage|private-default/)
    return result
}

function local(document: WorkspaceDocument) {
    const component = document.components[0]
    assert.ok(component?.type === "table" && component.controls)
    return component.controls
}

test("create, incremental edit and direct query resolve the same verified columns irrespective of their names", async () => {
    const controls = [
        { field: "id", intent: "search" }, { field: "order_no", intent: "search" }, { field: "stage", intent: "filter" },
        { field: "token", intent: "search" }, { field: "received", operator: "range" },
    ]
    const current = workspaceDocumentSchema.parse({ ...base, components: [table] })
    const query = toolCall("query_dataset", { ...target, mode: "rows", fields, controls })
    for (const response of [await turn(create(controls)), await turn(edit(controls), current, "增加编号、订单号、状态、标识和时间筛选"), await turn(query)]) {
        const bound = local(assertDraft(response))
        assert.equal(new Set(bound.map(c => c.id)).size, controls.length)
        assert.deepEqual(bound.map(c => [c.field, c.valueType, c.operator]), [
            ["id", "text", "contains"], ["order_no", "integer", "eq"], ["stage", "text", "eq"],
            ["token", "text", "eq"], ["received", "date", "range"],
        ])
    }
})

test("new local IDs are allocated without guessing column types or relaxing the stored document", async () => {
    for (const id of [0, null, "", undefined]) {
        const controls = [{ id, field: "order_no", valueType: "text" }, { field: "stage", id: "filter0" }]
        const bound = local(assertDraft(await turn(create(controls))))
        assert.equal(bound[0]?.id, "filter1")
        assert.equal(bound[0]?.valueType, "integer")
        assert.equal(workspaceDocumentSchema.safeParse({ ...base, components: [{ ...table, controls }] }).success, false)
    }
    const invalid = await turn(create([{ field: "id" }], { pageFilters: [{ id: 0, field: "stage" }] }))
    assert.ok(!invalid.some(block => block.kind === "draft"))
})

test("renaming an existing input retains its protected default unless removal is explicit", async () => {
    const control = { id: "saved", label: "编号", field: "id", operator: "eq", valueType: "text", defaultValue: "private-default" }
    const current = workspaceDocumentSchema.parse({ ...base, components: [{ ...table, controls: [control] }] })
    const rename = edit([{ field: "id", label: "订单编号" }])
    const renamed = local(assertDraft(await turn(rename, current, "将编号筛选框改名为订单编号")))
    assert.deepEqual(renamed, [{ ...control, label: "订单编号" }])
    const add = edit([{ field: "id" }, { field: "stage", id: 1 }])
    const updated = local(assertDraft(await turn(add, current, "增加状态筛选")))
    assert.deepEqual(updated[0], control)
    assert.equal(updated[1]?.id, "filter0")
    for (const request of ["清除 id 默认值", "清除编号的默认值", "no prefilled identifier, please"]) {
        const clear = local(assertDraft(await turn(edit([{ field: "id", defaultValue: null }]), current, request, true)))
        assert.equal(clear[0]?.defaultValue, undefined)
        assert.equal(clear[0]?.id, "saved")
    }
    const moved = await turn(edit([{ id: "saved", field: "stage" }]), current, "把筛选字段改成状态")
    assert.ok(!moved.some(block => block.kind === "draft"))
})

test("a label cannot clear another input or a fixed predicate", () => {
    const control = { label: "状态", operator: "eq", valueType: "text", defaultValue: "open" }
    const original = workspaceDocumentSchema.parse({ ...base,
        queries: [{ ...base.queries[0], filters: [{ field: "stage", operator: "eq", value: "open" }] }],
        components: [{ ...table, controls: [{ ...control, field: "stage", id: "a" }, { ...control, field: "id", id: "b" }] }],
    })
    const { current, values } = redactFilters(original)
    assert.ok(current)
    assert.deepEqual(restoreFilters(current, values), original)
    const omitted = structuredClone(current)
    const first = omitted.components[0]!
    assert.ok(first.type === "table")
    delete first.controls![0]!.defaultValue
    assert.throws(() => restoreFilters(omitted, values))
    const changed = { ...current, queries: current.queries.map(q => ({ ...q, filters: [] })) }
    assert.throws(() => restoreFilters(changed, values))
})

test("a plain list cannot silently drop even an empty optional control", async () => {
    const controls = [{ field: "payload" }, { field: "stage" }]
    const partial = await turn(create(controls))
    assertClarification(partial)
    assert.ok(!partial.some(block => block.kind === "draft"))
    for (const step of [
        create([{ field: "payload", defaultValue: "x" }]), create([{ field: "missing" }]),
        create([{ field: "stage" }], { pageFilters: [{ id: "page", field: "payload" }] }),
    ]) assert.ok(!(await turn(step)).some(block => block.kind === "draft"))
})

test("invalid native defaults get actionable clarification without revealing allowed values", async () => {
    for (const field of ["stage", "token"]) {
        const question = assertClarification(await turn(create([{ field, defaultValue: "bad" }]), undefined, "创建列表，" + field + " 初始值为 bad"))
        assert.match(question.text, /初始值无效/)
        assert.doesNotMatch(question.text, /private-stage|重试/)
        assert.deepEqual(question.options, [])
    }
})
