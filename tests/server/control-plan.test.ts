import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { bindControls } from "../../server/ai/control-plan.js"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { redactFilters, restoreFilters } from "../../server/ai/workspace-filter-values.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { assertClarification, assertDraft, assistantInput, fixturePrepareRead, fixtureSchema, readProposal, scriptedDraft, scriptedReads, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const target = { sourceId, tableName: "orders" }
const columns = [
    { name: "id", type: "varchar(32)" }, { name: "order_no", type: "bigint" },
    { name: "stage", type: "enum", enumValues: ["private-stage", "open"] }, { name: "token", type: "uuid" },
    { name: "received", type: "timestamp with time zone" }, { name: "payload", type: "jsonb" },
]
const fields = columns.map(c => c.name)
const table = { id: "orders", type: "table", queryId: "q", title: "订单" }
const query = { id: "q", datasourceId: sourceId, sql: `SELECT ${fields.join(", ")} FROM orders` }
const base = { version: 3, title: "订单管理", queries: [{ ...query, operation: queryOperation, table: "orders", fields }] }
const instruction = "创建一个订单管理工作台，可以搜索订单号，按订单状态筛选。"
const describe = toolCall("describe_dataset", target)

function create(controls: object[], extra?: object) {
    return toolCall("propose_workspace", {create:{ title:base.title, queries: [query], components: [{ ...table, controls, ...extra }],
    } })
}

function edit(controls: object[]) {
    return toolCall("propose_workspace", {
        operations: [{ type: "component.update", componentId: "orders", changes: { controls } }],
    })
}

async function turn(step: object, current?: WorkspaceDocument, message = instruction, approve = false, repairs: number | null = null) {
    const steps = [...(current ? [toolCall("describe_workspace", {})] : []), describe, step]
    const contexts: string[] = []
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id: sourceId, name: "orders", engine: "postgresql" }),
        isScopeCurrent: () => true,
        prepareRead: fixturePrepareRead,
        describe: async () => fixtureSchema({ tables: [{ name: "orders", columns }], warnings: [] }),
    }, () => ({
        async request(context) {
            contexts.push(JSON.stringify(context))
            return steps.shift() ?? step
        },
    }), { limits: { ...defaultAssistantLimits, repairs } })
    const input = assistantInput({ instruction: message, current, datasourceIds: [sourceId] })
    let result = await assistant.turn(input, turnOptions)
    if (approve) {
        const question = assertClarification(result)
        assert.doesNotMatch(JSON.stringify(result), /private-default/)
        assert.match(question.text, /已保存/)
        steps.push(toolCall("describe_workspace", {}), describe, step)
        result = await assistant.turn({ ...input, requestId: randomUUID(), instruction: question.options[0]!.label,
            continuation: { choices: question.options, choicesRef: question.choicesRef, optionIndex: 0 } }, turnOptions)
    }
    assert.doesNotMatch(contexts.join(" "), /private-stage|private-default/)
    return result
}

function local(document: WorkspaceDocument) {
    const component = document.components[0]
    assert.ok(component?.type === "table" && component.controls)
    return component.controls
}

test("new controls require a chosen operator and report only verified query fields for repair", () => {
    const sources = new Map([[sourceId, { engine: "postgresql" as const, primaryKeyTables: [], tables: [{ name: table.id, columns }] }]])
    const candidate = (control: object) => ({
        ...base, queries: [{ ...base.queries[0], sql: "SELECT id, stage FROM orders", fields: ["id", "stage"] }],
        components: [{ ...table, controls: [control] }],
    })
    for (const control of [{ field: "id" }, { field: "stage", operator: "contains" }, { field: "never_authorized", operator: "eq" }]) {
        const result = bindControls({ mode: "create", candidate: candidate(control) }, undefined, () => sources)
        const issue = result.issues?.[0]
        assert.ok(issue)
        const known = control.field !== "never_authorized"
        assert.equal(issue.path.at(-1), known ? "operator" : "field")
        assert.equal(issue.diagnostic?.code, known ? "control_operator" : "control_field")
        const feedback = issue.diagnostic?.constraint
        assert.deepEqual(feedback?.availableFields?.map(row => row.field).sort(), ["id", "stage"])
        assert.deepEqual(feedback?.availableFields?.find(row => row.field === "stage")?.operators, ["eq"])
        assert.equal(feedback?.control?.field, known ? control.field : undefined)
        assert.doesNotMatch(JSON.stringify(issue), /private-stage|never_authorized|order_no|payload/)
    }
    assert.ok(bindControls({ mode: "create", candidate: candidate({ field: "id", intent: "search" }) }, undefined, () => sources).issues)
})

test("a missing matching mode goes back to the model for either local or shared inputs before any preflight", async () => {
    const inspect = toolCall("describe_dataset", { sourceId, tableName: "events" })
    for (const key of ["controls", "pageFilters"]) for (const operator of ["eq", "contains"]) {
        const step = readProposal(sourceId, "SELECT state FROM events", [{ ...table, [key]: [{ field: "state" }] }])
        const path = ["candidate", "components", 0, key, 0, "operator"]
        const fix = toolCall("repair_proposal", { revision: 1, edits: [{ path, op: "set", value: operator }] })
        const trial = scriptedReads(sourceId, [inspect, step, fix])
        const document = assertDraft(await trial.run("按状态搜索"))
        assert.equal(trial.prepared.length, 1)
        assert.partialDeepStrictEqual(trial.requests[2], {
            editable: [path],
            validation: [{ path, code: "control_operator", constraint: {
                availableFields: [{ field: "state", type: "text", operators: ["contains", "eq"] }],
                control: { field: "state" },
            } }],
        })
        assert.partialDeepStrictEqual(document.components[0], { [key]: [{ field: "state", operator }] })
    }
})

test("wide input diagnostics retain the requested field and flag truncation", () => {
    const fields = Array.from({ length: 46 }, (_, i) => "col" + i)
    const columns = fields.map(name => ({ name, type: "TEXT" }))
    const sources = new Map([[sourceId, { engine: "sqlite" as const, primaryKeyTables: [], tables: [{ name: table.id, columns }] }]])
    const candidate = { ...base, queries: [{ ...base.queries[0], sql: "SELECT " + fields.join(",") + " FROM orders", fields }],
        components: [{ ...table, controls: [{ field: "col45" }] }] }
    const issue = bindControls({ mode: "create", candidate }, undefined, () => sources).issues?.[0]
    const feedback = issue?.diagnostic?.constraint
    assert.equal(feedback?.fieldsTruncated, true)
    assert.equal(feedback?.filterableCount, fields.length)
    assert.equal(feedback?.availableFields?.length, 32)
    assert.equal(feedback?.availableFields?.[0]?.field, "col45")
})

test("an unresolved query is diagnosed once and never blamed on its consumers", () => {
    const sources = new Map([[sourceId, { engine: "postgresql" as const, primaryKeyTables: [], tables: [{ name: table.id, columns }] }]])
    const controls = [{ field: "id", operator: "eq" }, { field: "stage", operator: "eq" }]
    const unavailable = { ...base.queries[0], inputs: ["private_missing"] }
    const valid = { ...base.queries[0], id: "other" }
    const candidate = { ...base, queries: [unavailable, valid], components: [
        { ...table, controls }, { ...table, id: "copy", pageFilters: controls },
        { ...table, queryId: valid.id, id: "second", controls: [{ field: "payload", operator: "eq" }] },
    ] }
    const result = bindControls({ mode: "create", candidate }, undefined, () => sources)
    assert.deepEqual(result.issues?.map(i => [i.path, i.diagnostic?.code]), [
        [["queries", 0], "control_query"],
        [["components", 2, "controls", 0, "field"], "control_type"],
    ])
    assert.equal(result.proposal, undefined)
    assert.equal(result.issues?.[0]?.diagnostic?.constraint, undefined)
    assert.equal(result.issues?.[1]?.diagnostic?.constraint?.filterableCount, 5)
    assert.doesNotMatch(JSON.stringify(result.issues), /private_missing|private-stage/)

    const current = workspaceDocumentSchema.parse({ ...base, components: [table] })
    const operations = [{ type: "query.replace", query: unavailable },
        { type: "component.update", componentId: table.id, changes: { controls } }]
    const edit = bindControls({ mode: "operations", candidate: { operations } }, current, () => sources)
    assert.deepEqual(edit.issues?.map(i => i.path), [["operations", 0, "query"]])
})

test("field, operator, type and query failures have distinct, value-free messages", async () => {
    for (const [step, pattern] of [
        [create([{ field: "private_missing", operator: "eq" }]), /第 1 个筛选框.*未匹配/],
        [create([{ field: "stage", operator: "contains" }]), /匹配方式不适用/],
        [create([{ field: "payload", operator: "eq" }]), /类型不支持筛选/],
        [create([{ field: "id", operator: "eq" }], { queryId: "private_missing" }), /无法核实筛选框关联的查询/],
    ] as const) {
        const question = assertClarification(await turn(step, undefined, instruction, false, 0))
        assert.match(question.text, pattern)
        assert.doesNotMatch(question.text, /private_missing|private-stage|payload|订单号|订单状态/)
    }
})

test("create, incremental edit and direct query resolve the same verified columns irrespective of their names", async () => {
    const controls = [
        { field: "id", operator: "contains" }, { field: "order_no", operator: "eq" }, { field: "stage", operator: "eq" },
        { field: "token", operator: "eq" }, { field: "received", operator: "range" },
    ]
    const current = workspaceDocumentSchema.parse({ ...base, components: [table] })
    for (const response of [await turn(create(controls)), await turn(edit(controls), current, "增加编号、订单号、状态、标识和时间筛选")]) {
        const bound = local(assertDraft(response))
        assert.equal(new Set(bound.map(c => c.id)).size, controls.length)
        assert.deepEqual(bound.map(c => [c.field, c.valueType, c.operator]), [
            ["id", "text", "contains"], ["order_no", "integer", "eq"], ["stage", "text", "eq"],
            ["token", "text", "eq"], ["received", "date", "range"],
        ])
    }
})

test("same SQL and query id on a different source never reuse control types, identities or private defaults", async () => {
    const other = randomUUID()
    const old = { id: "old", field: "id", operator: "eq", label: "旧控件", valueType: "text", defaultValue: "old-only" }
    const before = { ...query, sql: "SELECT id FROM orders", operation: queryOperation, fields: ["id"], table: table.id }
    const original = workspaceDocumentSchema.parse({ ...base, queries: [before], components: [{ ...table, controls: [old] }] })
    const { current } = redactFilters(original)
    assert.ok(current)
    const after = { ...before, datasourceId: other }
    const controls = [{ field: "id", operator: "eq" }]
    const source = (type: string) => ({ engine: "sqlite" as const, primaryKeyTables: [], tables: [
        { name: table.id, columns: [{ name: "id", type }] },
    ] })
    const sources = new Map<string, ReturnType<typeof source>>([[sourceId, source("TEXT")], [other, source("INTEGER")]])
    for (const mode of ["replace", "operations"] as const) {
        const candidate = mode === "replace" ? { ...original, queries: [after], components: [{ ...table, controls }] }
            : { operations: [
                { type: "query.replace", query: after },
                { type: "component.update", componentId: table.id, changes: { controls } },
            ] }
        const result = bindControls({ mode, candidate }, current, () => sources)
        assert.ok(result.proposal)
        const submitted = result.proposal.candidate
        const bound = Array.isArray(submitted.components) ? submitted.components[0].controls
            : Array.isArray(submitted.operations) && submitted.operations[1].changes.controls
        assert.deepEqual(bound, [{ id: "filter0", field: "id", label: "id", operator: "eq", valueType: "integer" }])
        assert.doesNotMatch(JSON.stringify(submitted), /old-only|__SHURIVA_FILTER_/)
    }
    // A full replacement can be rebound after both sources have been observed.
    // The incremental edit engine independently requires a same-source query.replace.
    const baseline = workspaceDocumentSchema.parse({ ...original, components: [{ ...table, controls: [
        { ...old, operator: "contains", defaultValue: undefined },
    ] }] })
    const steps = [toolCall("describe_workspace", {}), describe,
        toolCall("describe_dataset", { ...target, sourceId: other }),
        toolCall("propose_workspace", { replace: { title:base.title,
            queries: [{ id: before.id, datasourceId: other, sql: before.sql }], components: [{ ...table, controls }] } })]
    const assistant = new WorkspaceAssistant({
        getPublic: id => ({ id, name: table.id, engine: "sqlite" }),
        describe: async id => fixtureSchema({ tables: sources.get(id)!.tables, warnings: [] }),
        prepareRead: fixturePrepareRead, isScopeCurrent: () => true,
    }, () => ({ async request(context) {
        assert.ok(steps.length, JSON.stringify(Reflect.get(context as object, "validation")))
        return steps.shift()
    } }))
    const input = assistantInput({ current: baseline, instruction: "改用第二个数据源", datasourceIds: [sourceId, other] })
    const draft = assertDraft(await assistant.turn(input, turnOptions))
    assert.equal(draft.queries[0]?.datasourceId, other)
    assert.equal(local(draft)[0]?.valueType, "integer")
    assert.equal(local(draft)[0]?.operator, "eq")
    assert.equal(local(baseline)[0]?.operator, "contains")
})

test("only omitted local IDs are allocated, while explicit invalid IDs need correction", async () => {
    const controls = [{ field: "order_no", operator: "eq" }, { field: "stage", operator: "eq", id: "filter0" }]
    for (const key of ["controls", "pageFilters"]) {
        assertClarification(await turn(create([], { [key]: [{ ...controls[0], valueType: "integer" }] })))
    }
    const bound = local(assertDraft(await turn(create(controls))))
    assert.equal(bound[0]?.id, "filter1")
    assert.equal(bound[0]?.valueType, "integer")
    assert.equal(workspaceDocumentSchema.safeParse({ ...base, components: [{ ...table, controls }] }).success, false)
    for (const id of [0, null, ""]) {
        assertClarification(await turn(create([{ field: "order_no", operator: "eq", id }])))
    }
    const invalid = await turn(create([{ field: "id", operator: "eq" }], { pageFilters: [{ id: 0, field: "stage", operator: "eq" }] }))
    assert.ok(!invalid.some(block => block.kind === "draft"))
})

test("a workspace description can re-submit stored controls without supplying types or duplicate page definitions", async () => {
    const shared = { id: "common", label: "检索", field: "stage", operator: "eq", valueType: "text", defaultValue: "private-stage" }
    const localInput = { id: "search", label: "编号", field: "id", operator: "contains", valueType: "text" }
    const saved = workspaceDocumentSchema.parse({ ...base, components: [
        { ...table, pageFilters: [shared], controls: [localInput] },
        { ...table, id: "second", pageFilters: [{ ...shared, field: "id" }] },
    ] })
    const result = await scriptedDraft({
        getPublic: () => ({ id: sourceId, name: "orders", engine: "postgresql" }),
        isScopeCurrent: () => true,
        prepareRead: fixturePrepareRead,
        describe: async () => fixtureSchema({ tables: [{ name: "orders", columns }], warnings: [] }),
    }, { instruction: "只把标题改为调整标题", current: saved, datasourceIds: [sourceId] }, "replace", raw => {
        const visible = raw as { components: object[] }
        assert.doesNotMatch(JSON.stringify(visible), /private-stage|valueType/)
        assert.partialDeepStrictEqual(visible.components[1], { pageFilters: [{ ref: "common", field: "id" }] })
        return { ...visible, title: "调整标题", queries: [{ id: query.id }] }
    })
    assert.deepEqual(result.components, saved.components)
    assert.equal(result.title, "调整标题")
})

test("renaming an existing input retains its protected default unless removal is explicit", async () => {
    const control = { id: "saved", label: "编号", field: "id", operator: "eq", valueType: "text", defaultValue: "private-default" }
    const current = workspaceDocumentSchema.parse({ ...base, components: [{ ...table, controls: [control] }] })
    const rename = edit([{ field: "id", label: "订单编号" }])
    const renamed = local(assertDraft(await turn(rename, current, "将编号筛选框改名为订单编号")))
    assert.deepEqual(renamed, [{ ...control, label: "订单编号" }])
    const add = edit([{ field: "id" }, { field: "stage", operator: "eq" }])
    const updated = local(assertDraft(await turn(add, current, "增加状态筛选")))
    assert.deepEqual(updated[0], control)
    assert.equal(updated[1]?.id, "filter0")
    for (const request of ["清除 id 默认值", "清除编号的默认值", "no prefilled identifier, please"]) {
        const clear = local(assertDraft(await turn(edit([{ field: "id", defaultValue: null }]), current, request, true)))
        assert.equal(clear[0]?.defaultValue, undefined)
        assert.equal(clear[0]?.id, "saved")
    }
    const moved = await turn(edit([{ id: "saved", field: "stage", operator: "eq" }]), current, "把筛选字段改成状态")
    assert.ok(!moved.some(block => block.kind === "draft"))
})

test("control default bindings are protected independently of visible native SQL definitions", () => {
    const control = { label: "状态", operator: "eq", valueType: "text", defaultValue: "open" }
    const original = workspaceDocumentSchema.parse({ ...base,
        queries: [{ ...base.queries[0], sql: query.sql + " WHERE stage = :stage", parameters: { stage: "open" } }],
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
    assert.deepEqual(current.queries[0]?.parameters, { stage: "open" })
    const swapped = structuredClone(current)
    const second = swapped.components[0]!
    assert.ok(second.type === "table")
    second.controls![1]!.defaultValue = second.controls![0]!.defaultValue
    assert.throws(() => restoreFilters(swapped, values))
})

test("a plain list cannot silently drop even an empty optional control", async () => {
    const controls = [{ field: "payload", operator: "eq" }, { field: "stage", operator: "eq" }]
    const partial = await turn(create(controls))
    assertClarification(partial)
    assert.ok(!partial.some(block => block.kind === "draft"))
    for (const step of [
        create([{ field: "payload", operator: "eq", defaultValue: "x" }]), create([{ field: "missing", operator: "eq" }]),
        create([{ field: "stage", operator: "eq" }], { pageFilters: [{ id: "page", field: "payload", operator: "eq" }] }),
    ]) assert.ok(!(await turn(step)).some(block => block.kind === "draft"))
})

test("invalid native defaults get actionable clarification without revealing allowed values", async () => {
    for (const field of ["stage", "token"]) {
        const question = assertClarification(await turn(create([{ field, operator: "eq", defaultValue: "bad" }]), undefined, "创建列表，" + field + " 初始值为 bad", false, 0))
        assert.match(question.text, field === "token" ? /初始值.*UUID/ : /初始值.*枚举/)
        assert.doesNotMatch(question.text, /private-stage|重试/)
        assert.deepEqual(question.options, [])
    }
})
