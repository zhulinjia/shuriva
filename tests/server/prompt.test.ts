import { strict as assert } from "node:assert"
import { randomUUID } from "node:crypto"
import { fixturePrepareRead, fixtureSchema } from "../fixtures/assistant-input.js"
import { readFile } from "node:fs/promises"
import { test } from "node:test"
import { z } from "zod"
import { ConfiguredWorkspaceModel } from "../../server/ai/provider.js"
import { workspacePrompt } from "../../server/ai/prompt.js"
import { aiFailure } from "../../server/ai/failure.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { createApplication } from "../../server/application.js"
import { ServiceError } from "../../server/errors.js"
import { createWorkspacePromptCases } from "../workspace-prompt-eval-cases.js"
import { assistantInput, toolCall, turnOptions } from "../fixtures/assistant-input.js"
import { createFixture } from "./fixture.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"

const config = { provider: "custom" as const, model: "test-model", apiKey: "test-key", baseUrl: "https://model.test/v1" }
const context = { instruction: "查看记录", sources: [], results: [] }
const tool = { description: "本次注册的测试工具", inputSchema: z.strictObject({ id: z.string() }) }
const modelOptions = {
    signal: new AbortController().signal,
    tools: { fixture_info: tool },
    beforeSend() {},
}

test("the phrasing evaluation accepts scoped translations and rejects swapped meanings or incidental edits", async t => {
    const { directory, storage } = await createFixture(t)
    const { sources } = createApplication(storage)
    t.after(() => sources.close())
    const cases = (await createWorkspacePromptCases(directory, sources)).filter(c => c.id.startsWith("owned-table-phrasing-"))
    assert.equal(cases.length, 3)
    for (const sample of cases) {
        assert.ok("verify" in sample && sample.input.current?.version === 3)
        const doc = structuredClone(sample.input.current)
        const child = doc.components[2]
        assert.ok(child?.type === "table")
        child.columns = [{ field: "order_number", label: "单号" }, { field: "total_amount", label: "总金额" }]
        await sample.verify(doc, [])
        await assert.rejects(async () => sample.verify({ ...doc, title: "外部改动" }, []))
        child.columns[0]!.hidden = true
        await assert.rejects(async () => sample.verify(doc, []))
        child.columns = [{ field: "order_number", label: "总金额" }, { field: "total_amount", label: "单号" }]
        await assert.rejects(async () => sample.verify(doc, []))
    }
})

test("the workflow prompt advertises just the registered tools and reserves actual UTF-8 request bytes", async (t) => {
    const action = { kind: "call", tool: "fixture_info", args: { id: "example" } }
    const valid = chatToolReply(action, "assistant_step")
    const replies = [
        valid,
        { choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(action) }, finish_reason: "stop" }] },
        chatToolReply(action, "unknown_tool"),
        {
            choices: valid.choices.map((choice) => ({
                ...choice,
                message: {
                    ...choice.message,
                    tool_calls: choice.message.tool_calls.flatMap((call) => [call, { ...call, id: "call_duplicate" }]),
                },
            })),
        },
        chatToolReply({ ...action, tool: "constructor" }, "assistant_step"),
        chatToolReply({ ...action, blocks: [{ kind: "text", text: "unverified" }] }, "assistant_step"),
    ]
    const sizes: number[] = []
    const requests: string[] = []
    t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
        assert.equal(typeof init?.body, "string")
        const reply = replies[requests.length]
        requests.push(String(init?.body))
        return Response.json(reply)
    })
    const model = new ConfiguredWorkspaceModel(config)
    const request = () => model.request(context, { ...modelOptions, beforeSend(bytes) { sizes.push(bytes) } })
    assert.deepEqual(await request(), action)
    assert.equal(requests.length, 1)
    const messages: { role: string; content: string }[] = JSON.parse(requests[0]!).messages
    const markdown = await readFile(new URL("../../server/ai/prompts/workspace-prompt.md", import.meta.url), "utf8")
    const system = messages.find(({ role }) => role === "system")!.content
    assert.equal(system, markdown.trim())
    assert.match(system, /自主决定.*目标.*依赖.*分组.*方案/)
    assert.match(system, /讨论.*text.*建议/)
    assert.match(system, /自己拆解复杂需求.*不要求用户拆分/)
    assert.doesNotMatch(system, /inspect_proposal|repair_proposal|propose_workspace|delivery|list_workspace_capabilities/)
    const drafting = workspacePrompt({ validation: [] }, { propose_workspace: {}, list_workspace_capabilities: {},
        inspect_proposal: {}, repair_proposal: {} })
    assert.match(drafting, /followUp=true.*draft/)
    assert.match(drafting, /自主选择.*修正.*补查.*重提.*换方案.*保留用户要求/)
    assert.match(drafting, /knowledge.*list_workspace_capabilities.*contract.*section/)
    assert.match(drafting, /inspect_proposal.*revision.*changes.*proposalDiff/)
    assert.match(drafting, /repair_proposal.*keep_declared.*layoutEdits/)
    assert.match(drafting, /correctionMemory.*unverified.*passed.*工具通过.*subject.*callIndex/)
    assert.match(system, /explanation.*本轮真实证据.*阻碍.*未生效部分/)
    assert.match(system, /仅在无法自行取得必要信息时询问/)
    assert.doesNotMatch(drafting, /review_delivery|delivery\.requirements|targets\[/)
    assert.doesNotMatch(drafting, /reviewed:true/)
    assert.doesNotMatch(drafting, /\breplan\b|plan_workspace|editPlan/)
    assert.match(drafting, /原生只读 SQL/)
    assert.match(drafting, /validation.*path.*reason/)
    assert.doesNotMatch(drafting, /fixture_info|candidateSchemas":|test-key|query_dataset|\bperiods\b|支付订单|最近\s*7\s*天/)
    const editing = await readFile(new URL("../../server/ai/prompts/workspace-edit.md", import.meta.url), "utf8")
    assert.doesNotMatch(editing, /plan_workspace|editPlan|\breplan\b|query_dataset|\bperiods\b|支付订单/)
    const { toolCatalog, finish, ...requestContext } = JSON.parse(messages.find(({ role }) => role === "user")!.content)
    assert.deepEqual(toolCatalog.map((item: { name: string }) => item.name), ["fixture_info"])
    assert.match(finish, /text.*建议.*explanation/)
    assert.deepEqual(requestContext, context)
    for (let index = 1; index < replies.length; index++) {
        await assert.rejects(request(), (e: unknown) => e instanceof ServiceError &&
            (e.reason === "ai_invalid_response" || e.reason === "ai_invalid_tool_call"))
    }
    assert.equal(requests.length, replies.length)
    assert.deepEqual(sizes, requests.map((body) => Buffer.byteLength(body)))
})

test("an invalid assistant envelope is a response format error, unknown tools remain rejected", async (t) => {
    const finish = { kind: "finish", blocks: [{ kind: "question", text: "请选择单位", options: ["分"] }] }
    const replies = [chatToolReply(finish, "assistant_step"), chatToolReply(finish, "not_registered"),
        chatToolReply({ kind: "call", tool: "not_registered", args: {} }, "assistant_step")]
    t.mock.method(globalThis, "fetch", async () => Response.json(replies.shift()))
    const model = new ConfiguredWorkspaceModel(config)
    await assert.rejects(model.request(context, modelOptions), { reason: "ai_invalid_response" })
    await assert.rejects(model.request(context, modelOptions), { reason: "ai_invalid_tool_call" })
    await assert.rejects(model.request(context, modelOptions), { reason: "ai_invalid_tool_call" })
})

test("DeepSeek metadata reads are deduplicated and run serially, mixed calls never start", async (t) => {
    const id = randomUUID()
    const read = (name: string, args: object) => chatToolReply(args, name).choices[0]!.message.tool_calls[0]!
    const describe = (tableName: string) => read("describe_dataset", { sourceId: id, tableName })
    const batch = (...calls: ReturnType<typeof read>[]) => {
        const reply = chatToolReply({}, "unused")
        reply.choices[0]!.message.tool_calls = calls.map((call, index) => ({ ...call, id: "call_" + index }))
        return reply
    }
    const replies = [
        batch(describe("a"), describe("a"), describe("b")),
        chatToolReply({ blocks: [{ kind: "question", text: "请选择统计范围" }] }, "finish_turn"),
        ...[read("unknown", {}), read("finish_turn", { blocks: [{ kind: "text", text: "提前结束" }] }),
            read("propose_sql", { destination: "query", sourceId: id, sql: "SELECT id FROM a" }),
            read("propose_workspace", { create: {} }), read("describe_dataset", { sourceId: id, tableName: "b", delivery: { goal: "answer" } })]
            .flatMap((invalid) => Array.from({ length: 3 }, () => batch(describe("a"), invalid))),
        chatToolReply({ sourceId: id, tableName: "a" }, "describe_dataset"),
        chatToolReply({ create: {
            title: "统计", description: "private-proposal-marker",
            queries: [{ id: "q", datasourceId: id, sql: "SELECT id FROM a" }],
            components: [{ id: "c", type: "count", queryId: "q", title: "记录数" }],
            layout: { type: "container", id: "root", direction: "horizontal",
                children: [{ type: "component", componentId: "c", weight: -1 }] },
        } }, "propose_workspace"),
        chatToolReply({ revision: 1, edits: [{ op: "set", path: ["candidate","layout","children",0,"weight"], value: 1 }] }, "repair_proposal"),
    ]
    const requests: string[] = []
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        const body = JSON.parse(String(init.body))
        const prompt = body.messages[1].content
        requests.push(prompt)
        if (JSON.parse(prompt).purpose === "explain_failure") {
            assert.deepEqual(body.tools.map((entry: { function: { name: string } }) => entry.function.name), ["finish_turn"])
            assert.doesNotMatch(prompt, /SELECT|sourceId|results|提前结束/)
            const text = JSON.parse(prompt).failedCheck?.batch ? "我把需要分开的操作同时提交了，整批未执行，可以分步重试。"
                : "任务声明未通过核对，未执行读取。可重新生成。"
            return Response.json(chatToolReply({ blocks: [{ kind: "explanation", text }] }, "finish_turn"))
        }
        return Response.json(replies.shift())
    })
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id, name: "测试", engine: "sqlite" as const }), isScopeCurrent: () => true,
        prepareRead: fixturePrepareRead,
        describe: async () => fixtureSchema({ warnings: [],
            tables: ["a", "b"].map((name) => ({ name, columns: [{ name: "id", type: "INTEGER" }] })) }),
    }, () => new ConfiguredWorkspaceModel({ ...config, provider: "deepseek" }))
    const events: string[] = []
    const run = () => assistant.turn(assistantInput({ datasourceIds: [id], instruction: "统计人数" }), {
        ...turnOptions, onToolEvent: (event) => events.push(event.tool),
    })
    assert.equal((await run())[0]?.kind, "question")
    assert.deepEqual(events.splice(0), ["describe_dataset", "describe_dataset"])
    assert.deepEqual(JSON.parse(requests[1]!).results.map((result: { data: { name: string } }) => result.data.name), ["a", "b"])
    for (let i = 0; i < 5; i++) {
        const [block] = await run()
        assert.ok(block?.kind === "text" && block.modelText && block.blocked === "no_progress", JSON.stringify({ i, block }))
        const failure = JSON.parse(requests.at(-1)!)
        assert.equal(failure.purpose, "explain_failure")
        assert.ok(JSON.parse(requests.at(-2)!).validation?.length)
        // Retired declarations cannot commit a partial read or a new goal.
        if (i === 4) assert.equal(failure.failedCheck.code, "unrecognized_keys")
        else {
            assert.equal(failure.failedCheck.batch.executed, false)
            assert.equal(failure.failedCheck.batch.mode, "reads")
            assert.match(block.text, /整批未执行/)
        }
    }
    assert.deepEqual(events, [])
    const [corrected] = await run()
    assert.ok(corrected?.kind === "draft")
    assert.equal(corrected.document.components[0]?.title, "记录数")
    assert.equal(corrected.document.queries[0]?.table, "a")
    const { validation } = JSON.parse(requests.at(-1)!)
    assert.deepEqual(validation[0].path, ["candidate", "layout", "children", 0, "weight"])
    assert.doesNotMatch(requests.at(-1)!, /private-proposal-marker/)
    assert.equal(replies.length, 0)
})

test("a native query with an unavailable output is corrected before execution, with no rejected arguments replayed", async t => {
    const id = randomUUID()
    const target = { sourceId: id, tableName: "people" }
    const submit = (sql: string, title: string) => chatToolReply({ create: {
        title, queries: [{ datasourceId: id, sql }], components: [{ type: "table" }],
    } }, "propose_workspace")
    const replies = [
        chatToolReply(target, "describe_dataset"),
        submit("SELECT unseen FROM people", "rejected-marker"),
        submit("SELECT id FROM people", "已修正"),
    ]
    const sent: string[] = []
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        sent.push(JSON.parse(String(init.body)).messages.at(-1).content)
        return Response.json(replies.shift())
    })
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id, name: "测试", engine: "sqlite" }), isScopeCurrent: () => true,
        prepareRead: fixturePrepareRead,
        describe: async () => fixtureSchema({ warnings: [],
            tables: [{ name: target.tableName, columns: [{ name: "id", type: "INTEGER" }] }] }),
    }, () => new ConfiguredWorkspaceModel({ ...config, provider: "deepseek" }))
    const events: string[] = []
    const [draft] = await assistant.turn(assistantInput({ datasourceIds: [id], instruction: "列出所有人员编号" }), {
        ...turnOptions, onToolEvent: event => events.push(event.tool),
    })
    assert.equal(sent.length, 3)
    const { validation } = JSON.parse(sent[2]!)
    assert.deepEqual(validation[0].path, ["candidate", "queries", 0, "sql"])
    assert.doesNotMatch(sent[2]!, /rejected-marker/)
    assert.deepEqual(events, ["describe_dataset", "propose_workspace", "propose_workspace"])
    assert.ok(draft?.kind === "draft")
    assert.equal(draft.document.queries[0]?.sql, "SELECT id FROM people")
    assert.deepEqual(draft.document.queries[0]?.filters, [])
})

test("DeepSeek native tools bind omissions and request only a rejected property without resending the proposal", async t => {
    const id = randomUUID()
    const ranges = [
        { type: "calendar", unit: "day" }, { type: "calendar", unit: "day", offset: -1 },
        { type: "rolling", unit: "day", count: 7 }, { type: "rolling", unit: "day", count: 30 },
    ] as const
    const replies = [
        chatToolReply({}, "describe_dataset"),
        chatToolReply({ category: "component" }, "list_workspace_capabilities"),
        chatToolReply({ create: {
            description: "private-proposal-marker", queries: [{ sql: "SELECT id FROM orders" }],
            components: ranges.map((range, index) => ({
                id: "card" + index, type: "count", period: { field: "created_at", range },
            })),
            layout: { type: "container", id: "root", direction: "horizontal",
                children: ranges.map((_, i) => ({ type: "component", componentId: "card" + i, weight: i === 1 ? -1 : 1 })) },
        } }, "propose_workspace"),
        chatToolReply({ revision: 1, edits: [{ op: "set", path: ["candidate","layout","children",1,"weight"], value: 1 }] }, "repair_proposal"),
    ]
    const requests: string[] = []
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        requests.push(String(init.body))
        if (replies.length) return Response.json(replies.shift())
        assert.fail("a repaired draft must not trigger an extra review request")
    })
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id, name: "测试", engine: "sqlite" }), isScopeCurrent: () => true,
        prepareRead: fixturePrepareRead,
        describe: async () => fixtureSchema({ warnings: [], tables: [{ name: "orders", columns: [
            { name: "id", type: "INTEGER" }, { name: "created_at", type: "DATETIME" },
        ] }] }),
    }, () => new ConfiguredWorkspaceModel({ ...config, provider: "deepseek" }))
    const [draft] = await assistant.turn(assistantInput({
        datasourceIds: [id], instruction: "显示今天、昨天、最近7天、最近30天的订单统计",
    }), turnOptions)
    assert.ok(draft?.kind === "draft")
    assert.equal(requests.length, 4)
    assert.doesNotMatch(requests.join(""), /private-proposal-marker/)
    const { tools } = JSON.parse(requests[3]!)
    const names = tools.map((item: { function: { name: string } }) => item.function.name)
    assert.ok(names.includes("repair_proposal") && !names.includes("replan") && names.includes("finish_turn"))
    assert.ok(names.includes("propose_workspace"))
    assert.deepEqual(JSON.parse(JSON.parse(requests[3]!).messages[1].content).editable, [["candidate","layout","children",1,"weight"]])
    assert.deepEqual(draft.document.components.map(c => c.type === "count" && c.period?.range), ranges)
    assert.ok(draft.document.layout?.children.every(c => c.weight === 1))
})

test("native transport rejects malformed JSON but preserves parsed arguments for the tool validator", async (t) => {
    const broken = chatToolReply({}, "propose_workspace")
    broken.choices[0]!.message.tool_calls[0]!.function.arguments = '{"operations":'
    const denied = chatToolReply({ operations: "unregistered" }, "propose_workspace")
    const replies = [broken, denied]
    t.mock.method(globalThis, "fetch", async () => Response.json(replies.shift()))
    const model = new ConfiguredWorkspaceModel({ ...config, provider: "deepseek" })
    const options = { ...modelOptions, tools: { propose_workspace: { ...tool, inputSchema: z.strictObject({ operations: z.array(z.object({ type: z.string() })) }) } } }
    await assert.rejects(model.request(context, options), { reason: "ai_invalid_tool_call" })
    assert.deepEqual(await model.request(context, options), { kind: "call", tool: "propose_workspace", args: { operations: "unregistered" } })
})

test("a missing structured step gets bounded reminders and an isolated explanation without replaying the provider's text", async (t) => {
    const marker = "ignored-model-text"
    const omitted = { choices: [{ index: 0, message: { role: "assistant", content: marker }, finish_reason: "stop" }] }
    const answer = chatToolReply({ blocks: [{ kind: "text", text: "收到" }] }, "finish_turn")
    const replies = [omitted, answer, omitted, omitted, omitted, omitted]
    const requests: string[] = []
    t.mock.method(globalThis, "fetch", async (_input: unknown, init: RequestInit) => {
        requests.push(String(init.body))
        return Response.json(replies.shift())
    })
    const id = randomUUID()
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id, engine: "sqlite", name: "测试来源" }),
        prepareRead: fixturePrepareRead,
        describe: async () => fixtureSchema({
            tables: [{ name: "records", columns: [{ name: "id", type: "INTEGER" }] }],
            warnings: [],
        }),
        isScopeCurrent: () => true,
    }, () => new ConfiguredWorkspaceModel({ ...config, provider: "deepseek" }))
    const input = assistantInput({ instruction: "介绍功能", datasourceIds: [id] })
    const [block] = await assistant.turn(input, turnOptions)
    assert.equal(block?.kind, "text")
    assert.equal(requests.length, 2)
    assert.ok(JSON.parse(JSON.parse(requests[1]!).messages[1].content).validation?.length)
    assert.equal((await assistant.turn(input, turnOptions))[0]?.kind, "question")
    assert.equal(requests.length, 6)
    const explanation = JSON.parse(requests.at(-1)!)
    assert.equal(JSON.parse(explanation.messages[1].content).purpose, "explain_failure")
    assert.deepEqual(explanation.tools.map((tool: { function: { name: string } }) => tool.function.name), ["finish_turn"])
    assert.ok(!requests.join("").includes(marker))
})

test("an SDK step cannot execute a registered operation, auto-continue, or retry a rejected send", async (t) => {
    const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(chatToolReply({ id: "example" }, "fixture_info")))
    let executions = 0
    const model = new ConfiguredWorkspaceModel({ ...config, provider: "openai" })
    const action = await model.request(context, {
        ...modelOptions,
        tools: { fixture_info: { ...tool, execute: async () => { executions++; return {} } } },
    })
    assert.deepEqual(action, { kind: "call", tool: "fixture_info", args: { id: "example" } })
    assert.equal(executions, 0)
    assert.equal(fetch.mock.callCount(), 1)
    const failure = aiFailure("ai_source_scope_changed")
    for (const provider of ["openai", "anthropic", "deepseek", "custom"] as const) {
        let attempts = 0
        await assert.rejects(new ConfiguredWorkspaceModel({ ...config, provider }).request(context, {
            ...modelOptions,
            beforeSend() { attempts++; throw failure },
        }), (error) => error === failure)
        assert.equal(attempts, 1)
    }
    assert.equal(fetch.mock.callCount(), 1)
})

test("prompt comparison uses one decision protocol for both variants and includes authorized SQL parameters without business rows", async (t) => {
    const { directory, storage } = await createFixture(t)
    const { sources } = createApplication(storage)
    t.after(() => sources.close())
    const sample = (await createWorkspacePromptCases(directory, sources)).find(({ id }) => id === "title-only-edit")
    assert.ok(sample && "verify" in sample)
    const requests: string[] = []
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        const body = String(init.body)
        requests.push(body)
        const messages: { role: string; content: string }[] = JSON.parse(body).messages
        const input = JSON.parse(messages.find(({ role }) => role === "user")!.content)
        assert.equal(input.surface, "edit")
        assert.ok(!("editPlan" in input))
        assert.ok(!input.toolCatalog.some(({ name }: { name: string }) => name === "plan_workspace" || name === "replan"))
        const step = input.results.length === 0 ? toolCall("describe_workspace", {}) : toolCall("propose_workspace", { operations: [{ type: "workspace.rename", title: "订单待核查" }] })
        return Response.json(chatToolReply(step, "assistant_step"))
    })
    for (const prompt of [await readFile(new URL("../fixtures/workspace-prompt-baseline.md", import.meta.url), "utf8"), undefined]) {
        const assistant = new WorkspaceAssistant(sources, () => new ConfiguredWorkspaceModel(config, prompt))
        const blocks = await assistant.turn(assistantInput(sample.input), turnOptions)
        const draft = blocks.find((block) => block.kind === "draft")
        assert.ok(draft)
        await sample.verify(draft.document, blocks)
    }
    assert.equal(requests.length, 4)
    for (const serialized of requests) {
        assert.ok(serialized.includes(sample.input.instruction))
        assert.ok(serialized.includes("ORD-001"))
        assert.doesNotMatch(serialized, /ORD-002/)
    }
})

test("DeepSeek can submit the suggested layout repair verbatim without resending the draft or declaring delivery again", async t => {
    const id = randomUUID()
    const instruction = "横排显示三个订单列表，中间列表占三份宽度，两侧各占一份。"
    const components = ["left", "middle", "right"].map(id => ({ id, type: "table", queryId: "q", title: "private-marker-" + id }))
    const children = components.map((c, i) => ({ type: "component", componentId: c.id, weight: i === 1 ? 3 : 1 }))
    const layout = { type: "container", id: "private-marker-root", direction: "horizontal", children }
    const query = { id: "q", datasourceId: id, sql: "SELECT id FROM orders" }
    const replies = [
        chatToolReply({ sourceId: id, tableName: "orders" }, "describe_dataset"),
        chatToolReply({ create: {
            title: "订单列表", description: "private-marker-description", queries: [query], components,
            layout: { ...layout, children: children.map((child, i) => i === 1 ? { ...child, componentId: "left" } : child) },
        } }, "propose_workspace"),
    ]
    const requests: string[] = []
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        const body = String(init.body)
        requests.push(body)
        if (replies.length) return Response.json(replies.shift())
        const { suggestedRepair } = JSON.parse(JSON.parse(body).messages[1].content)
        return Response.json(chatToolReply(suggestedRepair, "repair_proposal"))
    })
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id, name: "测试", engine: "sqlite" }), isScopeCurrent: () => true,
        prepareRead: fixturePrepareRead,
        describe: async () => fixtureSchema({ warnings: [],
            tables: [{ name: "orders", columns: [{ name: "id", type: "INTEGER" }] }] }),
    }, () => new ConfiguredWorkspaceModel({ ...config, provider: "deepseek" }))
    const events: string[] = []
    const blocks = await assistant.turn(assistantInput({ datasourceIds: [id], instruction }), {
        ...turnOptions, onToolEvent: event => { if (event.tool === "propose_workspace") events.push(event.code) },
    })
    const body = JSON.parse(requests[2]!)
    assert.equal(body.tool_choice, "required")
    const tools: { function: { name: string; parameters: { required?: string[] } } }[] = body.tools
    for (const name of ["repair_proposal", "propose_workspace", "inspect_proposal", "list_workspace_capabilities", "describe_dataset"]) {
        assert.ok(tools.some(item => item.function.name === name), name)
    }
    const repair = tools.find(item => item.function.name === "repair_proposal")
    assert.deepEqual(new Set(repair?.function.parameters.required), new Set(["revision", "edits"]))
    const prompt = JSON.parse(body.messages[1].content)
    assert.ok(!Object.hasOwn(prompt, "delivery") && !Object.hasOwn(prompt, "targets"))
    assert.partialDeepStrictEqual(prompt.validation[0].constraint.layout, { kind: "duplicate", missingComponentIndices: [1] })
    assert.deepEqual(prompt.suggestedRepair, { revision: 1, edits: [{
        op: "place_component", path: ["candidate", "layout", "children", 1, "componentId"], componentIndex: 1,
    }] })
    assert.doesNotMatch(requests.join(""), /private-marker/)
    assert.equal(requests.length, 3)
    assert.deepEqual(events, ["invalid_draft", "ok"])
    const draft = blocks.find(block => block.kind === "draft")
    assert.ok(draft?.mode === "create")
    assert.deepEqual(draft.document.layout, layout)
    assert.deepEqual(draft.document.components, components)
    assert.partialDeepStrictEqual(draft.document.queries, [{ ...query, table: "orders", fields: ["id"] }])
})
