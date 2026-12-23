import { test } from "node:test"
import { randomUUID } from "node:crypto"
import assert from "node:assert/strict"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput, assertDraft, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const id = randomUUID()
const table = "ticket"
const target = { sourceId: id, tableName: table }
const describe = toolCall("describe_dataset", target)
const filter = { field: "rank", operator: "eq", value: 2 }
const query = (args: object) => toolCall("query_dataset", { ...target, ...args })
const count = (value: unknown) => query({ mode: "count", filters: [{ ...filter, value }] })
const rows = { mode: "rows", fields: ["state", "rank"] }
const current = workspaceDocumentSchema.parse({
    version: 2, title: "工单", queries: [{ id: "q", datasourceId: id, table, fields: rows.fields }],
    components: [{ type: "table", id: "t", title: "明细", queryId: "q" }],
})

async function simulate(steps: unknown[], instruction = "统计 rank = 2 的工单", edit = false) {
    const prompts: { validation?: { path: unknown[]; reason: string }[] }[] = []
    async function request(context: unknown) {
        prompts.push(context as typeof prompts[number])
        assert.ok(steps.length, "unexpected model call")
        return steps.shift()
    }
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id, name: "虚构测试", engine: "sqlite" }),
        isScopeCurrent: () => true,
        describe: async () => ({
            preferences: emptyDatasourcePreferences(), warnings: [],
            tables: [{ name: table, columns: [{ name: "state", type: "TEXT" }, { name: "rank", type: "INTEGER" },
                { name: "stamp", type: "DATETIME" }] }],
        }),
    }, () => ({ request, planEdit: request }))
    const result = await assistant.turn(assistantInput({ datasourceIds: [id], instruction, current: edit ? current : undefined }), turnOptions)
    assert.equal(steps.length, 0, JSON.stringify(result))
    return { result, prompts }
}

test("invalid column, order and aggregation return actionable feedback before a validated draft", async () => {
    const sum = { mode: "aggregate", measure: { field: "rank", fn: "sum" } }
    for (const [bad, good] of [
        [{ ...rows, fields: ["secret_typo", "rank"] }, rows],
        [{ ...rows, orderBy: { field: "secret_typo", direction: "asc" } }, { ...rows, orderBy: { field: "rank", direction: "asc" } }],
        [{ ...sum, measure: { ...sum.measure, field: "state" } }, sum],
    ] as const) {
        const { result, prompts } = await simulate([describe, query(bad), query(good)], "展示工单等级")
        assertDraft(result)
        assert.ok(prompts[2]?.validation?.[0]?.reason)
        assert.doesNotMatch(JSON.stringify(prompts[2]), /secret_typo/)
    }
})

test("the exact proposed value is used even when a different number appears in prose", async () => {
    const { result, prompts } = await simulate([describe, count(3)])
    assert.deepEqual(assertDraft(result).queries[0]?.filters, [{ ...filter, value: 3 }])
    assert.equal(prompts.length, 2)
})

test("unknown protocol properties are rejected and a fresh proposal can change the query shape", async () => {
    for (const invalid of [{ requirements: { reviewed: true } }, { revise: 1 }, { timeField: "stamp" }]) {
        const bad = query({ mode: "count", ...invalid })
        const { result, prompts } = await simulate([describe, bad, toolCall("replan", {}), query(rows)])
        assert.deepEqual(assertDraft(result).queries[0]?.fields, rows.fields)
        assert.doesNotMatch(JSON.stringify(prompts[2]), /reviewed|timeField|revise/)
        assert.match(prompts[2]?.validation?.[0]?.reason ?? "", /未声明/)
    }
})

test("a malformed replan cannot pass new values or execute an operation", async () => {
    const bad = query({ mode: "count", chart: "bar" })
    const { result, prompts } = await simulate([describe, bad, toolCall("replan", { sourceId: "unsafe" }), toolCall("replan", {}), count(2)])
    assert.deepEqual(assertDraft(result).queries[0]?.filters, [filter])
    assert.doesNotMatch(JSON.stringify(prompts), /unsafe/)
})

test("only a diagnosed redundant argument can be removed from a read", async () => {
    const period = { field: "stamp", range: { type: "calendar", unit: "day", offset: 0 } }
    const periods = { field: "stamp", ranges: [period.range, { ...period.range, offset: -1 }] }
    for (const [bad, fix] of [
        [{ measure: { field: "rank", fn: "sum" } }, {}], [{ chart: "bar" }, {}],
        [{ period, periods }, { period }], [{ period, periods }, { periods }],
    ]) {
        const { result } = await simulate([describe, query({ mode: "count", ...bad }), query({ mode: "count", ...fix })], "统计工单")
        assertDraft(result)
    }
})

test("a second correction uses the configured budget and preserves the filter", async () => {
    const fix = (value: unknown) => toolCall("repair_workspace", { fix1: { value } })
    const { result } = await simulate([describe, count("invalid"), fix("still invalid"), fix(2)])
    assert.deepEqual(assertDraft(result).queries[0]?.filters, [filter])
})

test("a diagnosed operator slot cannot erase a different predicate", async () => {
    const state = { field: "state", operator: "eq", value: "open" }
    const read = (...filters: object[]) => query({ mode: "rows", fields: rows.fields, filters })
    const bad = read({ ...filter, operator: "equals" }, state)
    const instruction = "rank = 2, state = open"
    const { prompts, result } = await simulate([describe, bad, read(filter, state)], instruction)
    assert.deepEqual(prompts[2]?.validation?.[0]?.path, ["filters", 0, "operator"])
    assert.deepEqual(assertDraft(result).queries[0]?.filters, [filter, state])
    const rejected = await simulate([describe, bad, read(filter)], instruction)
    assert.ok(rejected.result.every(block => block.kind !== "draft"))
})

test("a bad edit reference returns its precise path to the planner", async () => {
    const plan = (targetId: string) => toolCall("plan_workspace", { actions: [{ kind: "rename", targetId, title: "stage" }] })
    const { result, prompts } = await simulate([plan("typo"), plan("t")], "标题改成 stage", true)
    assert.deepEqual(prompts[1]?.validation?.[0]?.path, ["actions", 0, "targetId"])
    assert.equal(assertDraft(result).components[0]?.title, "stage")
})

test("a text search cannot silently become equality and a measure sort needs no generated alias", async () => {
    const controls = [{ field: "state", intent: "search" }]
    const { result } = await simulate([describe, query({ ...rows, controls })], "关键词包含匹配状态")
    const component = assertDraft(result).components[0]
    assert.ok(component?.type === "table" && component.controls?.[0]?.operator === "contains")
    const measure = { fn: "sum", field: "rank" }
    const aggregate = query({ mode: "aggregate", measure, groupBy: ["state"], orderBy: { target: "measure", direction: "desc" } })
    const doc = assertDraft((await simulate([describe, aggregate], "按状态分组，等级之和倒序")).result)
    assert.equal(doc.queries[0]?.orderBy?.field, doc.queries[0]?.aggregates?.[0]?.as)
})

test("a metadata argument failure identifies its path before either a single read or a batch runs", async () => {
    const invalid = toolCall("describe_dataset", { ...target, cursor: -1 })
    for (const first of [invalid, { kind: "metadata", calls: [describe, invalid] }]) {
        const { result, prompts } = await simulate([first, describe, count(2)])
        assert.deepEqual(prompts[1]?.validation?.[0]?.path, ["cursor"])
        assert.equal(Reflect.get(prompts[1]!, "results").length, 0)
        assert.deepEqual(assertDraft(result).queries[0]?.filters, [filter])
    }
})

test("a conflict between a non-edit plan and an edit goes back to the planner without applying the conflicting operation", async () => {
    const first = toolCall("plan_workspace", { actions: [{ kind: "other" }] })
    const wrong = toolCall("propose_workspace", { mode: "operations", candidate: {
        operations: [{ type: "component.rename", componentId: "t", title: "uncommitted" }],
    } })
    const corrected = toolCall("plan_workspace", { actions: [{ kind: "rename", targetId: "t", title: "committed" }] })
    const { result, prompts } = await simulate([first, wrong, corrected], "改一下标题", true)
    assert.deepEqual(prompts[2]?.validation?.[0]?.path, ["actions", 0, "kind"])
    assert.doesNotMatch(JSON.stringify(prompts[2]), /uncommitted/)
    assert.equal(assertDraft(result).components[0]?.title, "committed")
})

test("unavailable bindings only allow a fresh authorized plan without disclosing the rejected target", async () => {
    for (const tool of ["describe_dataset", "query_dataset"]) {
        const binding = tool === "describe_dataset" ? { tableName: "private_typo" } : { sourceId: randomUUID() }
        const { result, prompts } = await simulate([describe, tool === "describe_dataset" ? toolCall(tool, { ...target, ...binding }) : query({ ...rows, ...binding }),
            toolCall("replan", {}), query(rows)])
        const [actual] = assertDraft(result).queries
        assert.equal(actual?.datasourceId, id)
        assert.equal(actual?.table, table)
        assert.match(prompts[2]?.validation?.[0]?.reason ?? "", /授权目录/)
        assert.ok(!JSON.stringify(prompts[2]).includes(Object.values(binding)[0]!))
    }
})

test("multi-period card titles must fit after formatting and can be shortened by the model", async () => {
    const periods = { field: "stamp", ranges: [{ type: "calendar", unit: "day" }] }
    const cards = (title: string) => query({ mode: "count", periods, title })
    const { result, prompts } = await simulate([describe, cards("x".repeat(120)), toolCall("repair_workspace", { fix1: "记录" })])
    assert.deepEqual(prompts[2]?.validation?.[0]?.path, ["title"])
    assert.match(assertDraft(result).components[0]!.title, /^记录 · /)
})
