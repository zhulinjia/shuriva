import { queryOperation } from "../../shared/schemas/workspace-query.js"
import type { AssistantActivity } from "../../shared/schemas/assistant-activity.js"
import { test } from "node:test"
import { randomUUID } from "node:crypto"
import assert from "node:assert/strict"
import { submittedQuery } from "../../server/ai/proposal-store.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { ServiceError } from "../../server/errors.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { fixturePrepareRead, fixtureSchema, assistantInput, assertDraft, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const id = randomUUID()
const table = "ticket"
const target = { sourceId: id, tableName: table }
const describe = toolCall("describe_dataset", target)
const sql = "SELECT state, rank FROM ticket"
const query = (sourceId=id) => toolCall("propose_sql",{sourceId,sql,destination:"query"})
const current = workspaceDocumentSchema.parse({
    version: 2, title: "工单", queries: [{ id: "q", datasourceId: id, table, operation: queryOperation,sql,fields: ['state','rank'] }],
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
        prepareRead: fixturePrepareRead,
        isScopeCurrent: () => true,
        describe: async () => fixtureSchema({
            warnings: [],
            tables: [{ name: table, columns: [{ name: "state", type: "TEXT" }, { name: "rank", type: "INTEGER" },
                { name: "stamp", type: "DATETIME" }] }],
        }),
    }, () => ({ request, planEdit: request }))
    const activity: AssistantActivity[] = []
    const result = await assistant.turn(assistantInput({ datasourceIds: [id], instruction, current: edit ? current : undefined }),
        { ...turnOptions, onActivity: items => activity.push(...items) })
    assert.equal(steps.length, 0, JSON.stringify(result))
    return { result, prompts, activity }
}

test("a bad edit reference returns its precise path to the planner", async () => {
    const plan = (targetId: string) => toolCall("plan_workspace", { actions: [{ kind: "rename", targetId, title: "stage" }] })
    const { result, prompts, activity } = await simulate([plan("typo"), plan("t")], "标题改成 stage", true)
    assert.deepEqual(prompts[1]?.validation?.[0]?.path, ["actions", 0, "targetId"])
    assert.equal(assertDraft(result).components[0]?.title, "stage")
    assert.partialDeepStrictEqual(activity.filter(e => e.tool === "propose_workspace"), [{ kind: "system", code: "ok" }])
})

test("a rejected edit can use an authorized alternative directly, without accepting standalone SQL", async () => {
    const instruction = "标题改成 stage"
    const delivery = { goal: "edit", requirements: [{ requirement: instruction }] }
    const invalid = toolCall("propose_workspace", { mode: "operations", delivery, candidate: { operations: [
        { type: "component.update", componentId: "t", changes: { title: "" } },
    ] } })
    const rename = toolCall("plan_workspace", { actions: [{ kind: "rename", targetId: "t", title: "stage" }] })
    for (const attempts of [[invalid, rename], [invalid, query(), rename]]) {
        const { result, prompts, activity } = await simulate(attempts, instruction, true)
        assert.equal(assertDraft(result).components[0]?.title, "stage")
        assert.ok(prompts[1]?.validation?.length)
        assert.ok(!activity.some(item => item.kind === "tool" && item.tool === "propose_sql"))
        assert.equal(activity.filter(item => item.kind === "system" && item.tool === "propose_workspace").length, 1)
    }
})

test("a failed inspection can replan without disclosing the rejected reference or unlocking private mappings", async () => {
    const instruction = "排名列按数字显示"
    const schema = fixtureSchema({ warnings: [], tables: [{ name: table, columns: [
        { name: "state", type: "TEXT" }, { name: "rank", type: "INTEGER" },
    ] }] })
    schema.preferences.access.tables[0]!.columns[1]!.allowAiValues = true
    const steps = [
        toolCall("inspect_field", { targetRef: "private-wrong-ref", mode: "distinct",
            delivery: { goal: "edit", requirements: [{ requirement: instruction }] } }),
        toolCall("replan", {}),
        toolCall("plan_workspace", { actions: [
            { kind: "columnWidth", targetId: "t", field: "rank", width: 140 },
        ] }),
    ]
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id, name: "测试", engine: "sqlite" }),
        prepareRead: fixturePrepareRead, isScopeCurrent: () => true, describe: async () => schema,
        execute: async () => assert.fail("invalid references cannot read a value"),
    }, () => ({
        async request(context, { tools }) {
            const step = steps.shift()
            assert.ok(step && tools[step.tool])
            assert.ok(!tools.apply_field_dictionary)
            assert.doesNotMatch(JSON.stringify(context), /private-wrong-ref/)
            return step
        },
    }))
    const blocks = await assistant.turn(assistantInput({ datasourceIds: [id], instruction, current }), turnOptions)
    const [component] = assertDraft(blocks).components
    assert.ok(component?.type === "table" && component.columns?.some(c => c.field === "rank" && c.width === 140))
    assert.equal(steps.length, 0)
})

test("a model read batch and a cache hit retain their respective origins in activity", async () => {
    const lookup = toolCall("list_datasets", { search: "ticket" })
    const { activity } = await simulate([{ kind: "metadata", calls: [lookup, describe] }, describe, query()])
    assert.deepEqual(activity.filter(e => e.kind !== "model").map(e => [e.kind, e.tool]), [
        ["tool", "list_datasets"], ["tool", "describe_dataset"], ["reuse", "describe_dataset"], ["tool", "propose_sql"],
    ])
    assert.doesNotMatch(JSON.stringify(activity), /ticket|rank|SELECT/)
})

test("a metadata argument failure identifies its path before either a single read or a batch runs", async () => {
    const invalid = toolCall("describe_dataset", { ...target, cursor: -1 })
    for (const first of [invalid, { kind: "metadata", calls: [describe, invalid] }]) {
        const { result, prompts } = await simulate([first, describe, query()])
        assert.partialDeepStrictEqual(prompts[1]?.validation?.[0], { path: ["cursor"], tool: "describe_dataset", ...(first.kind === "metadata" && {callIndex: 1}) })
        assert.equal(Reflect.get(prompts[1]!, "results").length, 0)
        assert.partialDeepStrictEqual(result[0], {kind:"sql",sourceId:id,sql})
    }
})

test("a non-edit estimate does not veto a subsequent authorized edit", async () => {
    const first = toolCall("plan_workspace", { actions: [{ kind: "other" }] })
    const edit = toolCall("propose_workspace", { mode: "operations", candidate: {
        operations: [{ type: "component.rename", componentId: "t", title: "committed" }],
    } })
    const { result, prompts } = await simulate([first, edit], "改一下标题", true)
    assert.equal(prompts.length, 2)
    assert.deepEqual(assertDraft(result), { ...current, components: [{ ...current.components[0], title: "committed" }] })
})

test("C22 distinct operations under the same synthetic editPlan diagnostic do not trigger a split", async () => {
    const plan = toolCall("plan_workspace", { actions: [{ kind: "add", outputs: ["count"] }] })
    const propose = (op: object) => toolCall("propose_workspace", { mode: "operations", candidate: { operations: [op] } })
    const { prompts, result } = await simulate([
        plan,
        propose({ type: "workspace.rename", title: current.title }),
        propose({ type: "component.rename", componentId: "t", title: "明细" }),
        propose({ type: "component.update", componentId: "t", changes: { title: "明细" } }),
        propose({ type: "component.rename", componentId: "t", title: "修订" }),
    ], "修改", true)
    for (const prompt of prompts.slice(2)) {
        assert.deepEqual(prompt.validation?.[0]?.path, ["editPlan"])
        assert.ok(!Object.hasOwn(prompt, "recovery"))
    }
    assert.equal(assertDraft(result).components[0]?.title, "修订")
})

test("C27 an identical SELECT rechecks a failed preflight instead of replaying a driver failure", async () => {
    const steps = [describe, query(), query()]
    let calls = 0
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id, name: "虚构测试", engine: "sqlite" }),
        isScopeCurrent: () => true,
        describe: async () => fixtureSchema({ warnings: [], tables: [{ name: table,
            columns: [{ name: "state", type: "TEXT" }, { name: "rank", type: "INTEGER" }] }] }),
        prepareRead: async prepared => {
            if (!calls++) throw new ServiceError("invalid_input", "预检未通过", "sql_invalid")
            return fixturePrepareRead(prepared)
        },
    }, () => ({ async request() { return steps.shift() } }))
    const result = await assistant.turn(assistantInput({ datasourceIds: [id], instruction: "读取明细" }), turnOptions)
    assert.equal(calls, 2)
    assert.equal(result[0]?.kind, "sql")
    assert.deepEqual(steps, [])
})

test("C22 distinct query lookups retain independent correction opportunities", async () => {
    const missing = ["one", "two", "three"].map(queryId => toolCall("describe_workspace", { queryId }))
    const valid = toolCall("describe_workspace", { queryId: "q" })
    const changed = sql + " ORDER BY rank"
    const { result, prompts } = await simulate([...missing, valid, replace(changed)], "排序", true)
    assert.equal(assertDraft(result).queries[0]?.sql, changed)
    for (const prompt of prompts.slice(1, 4)) assert.deepEqual(prompt.validation?.[0]?.path, ["queryId"])
})

test("a denied dataset cannot leak its name to a fresh plan", async () => {
    const { result, prompts } = await simulate([describe, toolCall("describe_dataset", {...target,tableName:"private_typo"}), toolCall("replan",{}),query()])
    assert.partialDeepStrictEqual(result[0], { kind: "sql",sourceId:id,sql })
    assert.doesNotMatch(JSON.stringify(prompts[2]), /private_typo/)
})

const replace = (sql: string) => toolCall("propose_workspace", {
    mode: "operations", candidate: { operations: [{ type: "query.replace", query: { id: "q", datasourceId: id, sql } }] },
})

test("one decision edits a visible query with no compulsory plan, description or summary", async () => {
    const next = sql + " ORDER BY rank DESC"
    const { result, prompts } = await simulate([replace(next)], "change order", true)
    assert.equal(prompts.length, 1)
    assert.equal(Reflect.get(prompts[0]!, "queries")[0].sql, sql)
    assert.equal(assertDraft(result).queries[0]?.sql, next)
    assert.equal(current.queries[0]?.sql, sql)
})

test("only explicitly submitted SQL is a patch target, never an API query or retained query", () => {
    const queries = [{ id: "m", datasourceId: id, table: "orders", fields: ["id"] }, { id: "q" }, { id: "s", datasourceId: id, sql }]
    const proposal = { candidate: { queries, components: [{ sql }] } }
    for (const index of [0, 1, 3]) assert.equal(submittedQuery(proposal, ["candidate", "queries", index, "sql"]), undefined)
    assert.equal(submittedQuery(proposal, ["candidate", "components", 0, "sql"]), undefined)
    assert.equal(submittedQuery(proposal, ["candidate", "queries", 2, "sql"]), queries[2])
})

test("a failed query round-trips the actual SQL and accepts a patch only at the diagnosed path", async () => {
    const bad = sql + " WHERE missing_column >= 2"
    const fixed = sql + " WHERE rank >= :minimum"
    const path = ["candidate", "operations", 0, "query", "sql"]
    const repair = (path: (string | number)[]) => toolCall("repair_proposal", { revision: 1, edits: [{ path, op: "set", value: fixed },
        { path: [...path.slice(0,-1), "parameters"], op: "set", value: { minimum: 2 } }] })
    const { result, prompts } = await simulate([replace(bad), repair(path)], "filter ranks", true)
    assert.equal(Reflect.get(prompts[1]!, "submitted").candidate.operations[0].query.sql, bad)
    assert.ok(prompts[1]?.validation?.[0]?.reason)
    assert.partialDeepStrictEqual(assertDraft(result).queries[0], { id: "q", sql: fixed, parameters: { minimum: 2 } })
    const retry = await simulate([replace(bad), repair(["candidate", "operations", 0, "query", "id"]), repair(path)], "filter ranks", true)
    assert.equal(assertDraft(retry.result).queries[0]?.sql, fixed)
    assert.deepEqual(retry.prompts[2]?.validation?.[1], retry.prompts[1]?.validation?.[0])
    const resent = await simulate([replace(bad), replace(fixed), toolCall("repair_proposal", {
        revision: 2, edits: [{ path: [...path.slice(0, -1), "parameters"], op: "set", value: { minimum: 2 } }],
    })], "filter ranks", true)
    assert.equal(assertDraft(resent.result).queries[0]?.sql, fixed)
    assert.equal(Reflect.get(resent.prompts[2]!, "revision"), 2)
    assert.equal(Reflect.get(resent.prompts[2]!, "submitted").candidate.operations[0].query.sql, fixed)
    assert.equal(current.queries[0]?.sql, sql)
})

test("unknown contract feedback returns to the decision loop and does not execute pending batch reads", async () => {
    const invalid = toolCall("list_workspace_capabilities", { contract: "operation.nonexistent" })
    const { result, prompts } = await simulate([{ kind: "metadata", calls: [invalid, describe] }, describe, query()])
    assert.deepEqual(prompts[1]?.validation?.[0]?.path, ["contract"])
    assert.equal(Reflect.get(prompts[1]!, "results").length, 0)
    assert.equal(result[0]?.kind, "sql")
})

test("a strict action reports its own allowed keys across exploration without exposing unknown properties", async () => {
    const bad = toolCall("plan_workspace", { actions: [{ kind: "rename", targetId: "t", title: "检查", privateKey: "privateValue" }] })
    const fixed = toolCall("plan_workspace", { actions: [{ kind: "rename", targetId: "t", title: "检查" }] })
    const { prompts, result } = await simulate([bad, describe, fixed], "重命名", true)
    assert.equal(assertDraft(result).components[0]?.title, "检查")
    assert.deepEqual(prompts[1]?.validation, prompts[2]?.validation)
    assert.match(prompts[1]!.validation![0]!.reason, /kind.*targetId.*title/)
    assert.doesNotMatch(JSON.stringify(prompts), /privateKey|privateValue/)
})

test("an invalid question choice reports the exact reference before delivery", async () => {
    const wrong = { kind: "question", text: "选哪个？", options: [{ label: "未知", ref: "r9:5" }] }
    const { result, prompts } = await simulate([{ kind: "finish", blocks: [wrong] }, describe, query()])
    assert.partialDeepStrictEqual(prompts[1]?.validation?.[0], {
        code: "invalid_reference", path: ["blocks", 0, "options", 0, "ref"], tool: "finish_turn",
    })
    assert.equal(result[0]?.kind, "sql")
})

test("SQL repairs can retrieve the requested contract without a second tool call", async () => {
    const bad = replace(sql + " WHERE missing_column >= 2")
    const corrected = sql + " WHERE rank >= 2"
    const patch = toolCall("repair_proposal", { revision: 1, edits: [
        { op: "set", path: ["candidate", "operations", 0, "query", "sql"], value: corrected },
    ] })
    const { prompts, result } = await simulate([bad, toolCall("list_workspace_capabilities", { contract: "query" }), patch], "检查", true)
    const [response] = Reflect.get(prompts[2]!, "results")
    assert.equal(response.data.contract, "query")
    assert.match(JSON.stringify(response.data.parameters), /datasourceId/)
    assert.equal(assertDraft(result).queries[0]?.sql, corrected)
})
