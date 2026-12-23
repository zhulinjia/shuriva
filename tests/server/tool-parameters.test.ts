import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { asSchema, type JSONSchema7 } from "ai"
import { localDay, shiftDay } from "../../shared/calendar-days.js"
import { ConfiguredWorkspaceModel } from "../../server/ai/provider.js"
import { editPlanSchema, type EditPlan } from "../../server/ai/schemas/edit-plan.js"
import { planningTools } from "../../server/ai/tools/planning.js"
import { proposalParameters } from "../../server/ai/schemas/proposal-parameters.js"
import { proposalControlSchema } from "../../server/ai/schemas/control-intent.js"
import { queryDatasetInputSchema } from "../../server/ai/schemas/workspace-tool-input.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { WorkspaceTools } from "../../server/ai/workspace-tools.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput, assertDraft, turnOptions } from "../fixtures/assistant-input.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"

const signal = new AbortController().signal
const options = { signal, sources: [], getDataset: () => undefined, propose: () => [], describeWorkspace: () => ({}), observedColumns: () => undefined }

function expand({ definitions, ...schema }: JSONSchema7) {
    const used = new Set<string>()
    const result = JSON.parse(JSON.stringify(schema, (_, node: unknown) => {
        if (!node || typeof node !== "object" || !("$ref" in node)) return node
        const id = String(node.$ref).match(/^#\/definitions\/(\w+)$/u)?.[1]
        assert.ok(id && definitions && Object.hasOwn(definitions, id))
        used.add(id)
        return definitions[id]
    }))
    assert.equal(used.size, Object.keys(definitions ?? {}).length)
    return result
}

test("local references expand to every public proposal field and constraint, including repairs", async () => {
    const registry = new WorkspaceTools(options)
    registry.run("describe_workspace", {})
    const querySchema = await asSchema(registry.forStep().query_dataset!.inputSchema).jsonSchema
    assert.deepEqual(expand(querySchema), JSON.parse(JSON.stringify(await asSchema(queryDatasetInputSchema).jsonSchema)))
    for (const [mode, contract] of [
        [undefined, proposalParameters.editing], ["create", proposalParameters.creation],
        ["operations", proposalParameters.operations], ["count", proposalParameters.count], ["replace", proposalParameters.replacement],
    ] as const) {
        const tools = registry.forStep("propose_workspace", mode)
        const schema = await asSchema(tools.propose_workspace!.inputSchema).jsonSchema
        const raw = await asSchema<unknown>(contract).jsonSchema
        const intent = await asSchema(proposalControlSchema).jsonSchema
        const projected = JSON.stringify(raw, (key, value) => {
            if (key === "items" && value?.properties?.operator && value.properties.valueType && value.properties.field) return intent
            if (value?.properties?.type?.const === "metric") return { ...value, required: value.required.filter((k: string) => k !== "field") }
            return key === "subview" || key === "api" ? undefined : value
        })
        assert.deepEqual(expand(schema), JSON.parse(projected))
        if (!mode) assert.ok(Buffer.byteLength(JSON.stringify(schema)) < Buffer.byteLength(projected) * 0.4)
    }
})

test("planning declarations share repeated branches without bypassing Zod refinements", async () => {
    const plan = asSchema(planningTools("plan").plan_workspace!.inputSchema)
    const original = await asSchema(editPlanSchema).jsonSchema
    const compact = await plan.jsonSchema
    assert.deepEqual(expand(compact), JSON.parse(JSON.stringify(original)))
    assert.ok(Buffer.byteLength(JSON.stringify(compact)) < Buffer.byteLength(JSON.stringify(original)) * 0.85)
    // Raw provider arguments reach the turn validator so it can report
    // the failing action without exposing the rejected payload.
    assert.equal(plan.validate, undefined)
    assert.equal(editPlanSchema.safeParse({ actions: [{ kind: "update", targetId: "a", aspect: "query" }] }).success, false)
    assert.equal(editPlanSchema.safeParse({ actions: [{ kind: "add", outputs: ["count", "count"] }] }).success, true)
    assert.equal(editPlanSchema.safeParse({ actions: [{ kind: "add", outputs: ["count"], population: "all" }] }).success, false)
})

test("a native plan with a missing property is rejected inside the turn and only the corrected plan can apply", async t => {
    const id = randomUUID()
    const current = workspaceDocumentSchema.parse({
        version: 2, title: "Directory", queries: [{ id: "q", datasourceId: id, table: "directory", fields: ["name"] }],
        components: [{ type: "table", id: "list", queryId: "q", title: "Names" }],
    })
    const plans = [
        { kind: "rename", targetId: "list" },
        { kind: "rename", targetId: "list", title: "姓名" },
    ]
    const requests: string[] = []
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        requests.push(JSON.parse(String(init.body)).messages.at(-1).content)
        return Response.json(chatToolReply({ actions: [plans.shift()] }, "plan_workspace"))
    })
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id, name: "Sample", engine: "sqlite" }), isScopeCurrent: () => true,
        describe: async () => ({ preferences: emptyDatasourcePreferences(), warnings: [],
            tables: [{ name: "directory", columns: [{ name: "name", type: "TEXT" }] }] }),
    }, () => new ConfiguredWorkspaceModel({ provider: "deepseek", baseUrl: "https://model.test", model: "test", apiKey: "test" }))
    const draft = assertDraft(await assistant.turn(assistantInput({ instruction: "标题改成姓名", current, datasourceIds: [id] }), turnOptions))
    assert.equal(requests.length, 2)
    const { validation } = JSON.parse(requests[1]!)
    assert.deepEqual(validation[0].path, ["actions", 0, "title"])
    assert.match(validation[0].reason, /string/)
    assert.deepEqual(draft, { ...current, components: [{ ...current.components[0], title: "姓名" }] })
})

test("component edits send just the planned properties, including their constraints and repair path", async () => {
    const registry = new WorkspaceTools(options)
    registry.run("describe_workspace", {})
    const shape = async (actions: EditPlan["actions"], mode?: string) => {
        const tool = registry.forStep("propose_workspace", mode, { actions }).propose_workspace!
        return expand(await asSchema(tool.inputSchema).jsonSchema)
    }
    const controls: EditPlan["actions"][number] = { kind: "update", targetId: "list", aspect: "controls" }
    const list = await shape([controls])
    assert.equal(list.properties.mode.const, "operations")
    const op = list.properties.candidate.properties.operations.items
    assert.equal(op.properties.type.const, "component.update")
    assert.deepEqual(Object.keys(op.properties.changes.properties), ["controls"])
    assert.match(JSON.stringify(op), /"intent"/)
    assert.doesNotMatch(JSON.stringify(op), /"valueType"|"query\.add"/)
    assert.deepEqual(await shape([controls], "operations"), list)
    const multi = await shape([{ ...controls, aspect: "countFilters" }, { ...controls, aspect: "period" }])
    const changes = multi.properties.candidate.properties.operations.items.properties.changes
    assert.deepEqual(Object.keys(changes.properties).sort(), ["filters", "period"])
    assert.equal(changes.additionalProperties, false)
    assert.match(JSON.stringify(await shape([controls, { ...controls, aspect: "binding" }])), /"query\.add"/)
    assert.match(JSON.stringify(await shape([controls], "replace")), /"const":"replace"/)
})

test("focused add contracts cover every planned component and never narrow another step", async () => {
    const registry = new WorkspaceTools(options)
    const plan: EditPlan = { actions: [{ kind: "add", outputs: ["metric", "count", "line"] }] }
    const shape = async (editPlan?: EditPlan, mode?: string) =>
        JSON.stringify(await asSchema(registry.forStep("propose_workspace", mode, editPlan).propose_workspace!.inputSchema).jsonSchema)
    assert.doesNotMatch(await shape(plan), /component\.add/)
    registry.run("describe_workspace", {})
    const all = await shape()
    const focused = await shape(plan)
    assert.match(focused, /"const":"metric"/)
    assert.match(focused, /"const":"count"/)
    assert.match(focused, /"const":"chart"/)
    assert.doesNotMatch(focused, /table\.columns|component\.remove/)
    assert.equal(await shape(plan, "operations"), focused)
    assert.equal(await shape(plan, "replace"), await shape(undefined, "replace"))
    assert.equal(await shape({ actions: [{ kind: "add", outputs: ["table"] }] }), all)
    assert.equal(await shape({ actions: [{ kind: "add", outputs: Array.from({ length: 21 }, () => "metric" as const) }] }), all)
    assert.equal(await shape({ actions: [...plan.actions, { kind: "update", aspect: "columns", targetId: "t" }] }), all)
    assert.ok(registry.forStep(undefined, undefined, { actions: [{ kind: "other" }] }).query_dataset)
    assert.equal(await shape(), all)
})

test("native and catalog providers receive complete tool-local definitions", async t => {
    const registry = new WorkspaceTools(options)
    registry.run("describe_workspace", {})
    const tools = registry.forStep()
    const checks = await Promise.all(["propose_workspace", "query_dataset"].map(async name =>
        [name, expand(await asSchema(tools[name]!.inputSchema).jsonSchema)] as const))
    let body = ""
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        body = String(init.body)
        const blocks = [{ kind: "text", text: "请补充说明", refs: [] }]
        const finish = { kind: "finish", blocks }
        if (JSON.parse(body).system) return Response.json({
            id: "msg", type: "message", role: "assistant", model: "test", stop_reason: "end_turn", stop_sequence: null,
            content: [{ type: "text", text: JSON.stringify(finish) }], usage: { input_tokens: 1, output_tokens: 1 },
        })
        return Response.json(body.includes('"assistant_step"') ? chatToolReply(finish, "assistant_step")
            : chatToolReply({ blocks }, "finish_turn"))
    })
    for (const provider of ["openai", "deepseek", "anthropic", "custom"] as const) {
        const model = new ConfiguredWorkspaceModel({ provider, baseUrl: "https://model.test", model: provider === "anthropic" ? "claude-sonnet-4-6" : "test", apiKey: "test" })
        await model.request({}, { tools, signal, beforeSend() {} })
        const request = JSON.parse(body)
        const text = request.messages.find((msg: { role: string }) => msg.role === "user").content
        for (const [name, expected] of checks) {
            const parameters = request.tools?.find((entry: { function?: { name: string } }) => entry.function?.name === name)?.function.parameters
                ?? JSON.parse(typeof text === "string" ? text : text[0].text).toolCatalog.find((tool: { name: string }) => tool.name === name).parameters
            assert.deepEqual(expand(parameters), expected)
        }
    }
})

test("a three-period distinct count sends only the planned increment and preserves the original table", async t => {
    const id = randomUUID()
    const table = "orders"
    const current = workspaceDocumentSchema.parse({
        version: 2, title: "Orders", queries: [{ id: "q", datasourceId: id, table, fields: ["email"], distinct: true }],
        components: [{ type: "table", id: "list", queryId: "q", title: "Buyers" }],
    })
    const query = { id: "agg", table, datasourceId: id, fields: ["people"], aggregates: [{ fn: "countDistinct", field: "email", as: "people" }] }
    const additions = [{ type: "rolling", unit: "day", count: 7 }, { type: "calendar", unit: "day" }, { type: "calendar", unit: "day", offset: -1 }]
        .map((range, i) => ({ type: "component.add", component: {
            type: "metric", id: "m" + i, title: ["最近7天", "今天", "昨天"][i], queryId: "agg", field: "people",
            valueFormat: { format: "number" }, period: { field: "created", range },
        } }))
    const batch = chatToolReply({}, "describe_workspace")
    batch.choices[0]!.message.tool_calls.push({ ...chatToolReply({}, "list_workspace_capabilities").choices[0]!.message.tool_calls[0]!, id: "more" })
    const replies = [
        chatToolReply({ actions: [{ kind: "add", outputs: ["metric", "metric", "metric"] }] }, "plan_workspace"),
        batch, chatToolReply({ sourceId: id, tableName: table }, "describe_dataset"),
        chatToolReply({ mode: "operations", presentation: "live", candidate: { operations: [{ type: "query.add", query }, ...additions] } }, "propose_workspace"),
    ]
    const requests: string[] = []
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        requests.push(String(init.body))
        return Response.json(replies.shift())
    })
    const model = new ConfiguredWorkspaceModel({ provider: "deepseek", baseUrl: "https://model.test", model: "test", apiKey: "test" })
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id, name: "Sample", engine: "sqlite" }), isScopeCurrent: () => true,
        describe: async () => ({ preferences: emptyDatasourcePreferences(), warnings: [],
            tables: [{ name: table, columns: [{ name: "email", type: "TEXT" }, { name: "created", type: "DATETIME" }] }] }),
    }, () => model)
    const task = assistantInput({ instruction: "还需要最近7天 今天 昨天 的统计", datasourceIds: [id], current })
    task.continuation = { previousInstruction: "最近充值人数，按邮箱去重\n先按全部订单统计，不筛状态" }
    const draft = assertDraft(await assistant.turn(task, turnOptions))
    assert.deepEqual(draft.components.map(c => c.title), ["Buyers", "最近7天", "今天", "昨天"])
    assert.equal(requests.length, 4)
    const sizes = requests.map(request => Buffer.byteLength(request))
    t.diagnostic("SDK request bytes " + sizes.join(" + "))
    t.diagnostic("Tool bytes " + requests.map(request => Buffer.byteLength(JSON.stringify(JSON.parse(request).tools))).join(" + "))
    assert.ok(sizes.reduce((sum, bytes) => sum + bytes) < 120_000)
    for (const request of requests.slice(2)) {
        const tools = JSON.parse(request).tools
        const proposal = tools.find((tool: { function: { name: string } }) => tool.function.name === "propose_workspace").function.parameters
        assert.equal(proposal.properties.mode.const, "operations")
        assert.match(JSON.stringify(proposal), /countDistinct/)
        assert.doesNotMatch(JSON.stringify(proposal), /chartType|table\.columns|component\.remove/)
        const intent = tools.find((tool: { function: { name: string } }) => tool.function.name === "query_dataset")
        assert.equal(intent.function.parameters.properties.mode.enum?.[0] ?? intent.function.parameters.properties.mode.const, "aggregate")
        assert.ok(intent.function.parameters.properties.periods)
        assert.doesNotMatch(JSON.stringify(intent.function.parameters), /columns|chartType|pageFilters/)
    }
})

test("order lookup followed by four paid counts keeps one query for the cards and bounds SDK request bytes", async t => {
    const id = randomUUID()
    const table = "commerce_orders"
    const target = { sourceId: id, tableName: table }
    const fields = ["id", "status", "created_at"]
    const controls = [{ field: "id", intent: "search", label: "订单号" }, { field: "status", intent: "filter", label: "订单状态" }]
    const instruction = "创建一个订单管理工作台，可以搜索订单号，按订单状态筛选。"
    // Fixed and rolling windows must both survive unchanged.
    const today = localDay(new Date())
    const query = { id: "stats", datasourceId: id, table, fields: ["id"],
        filters: [{ field: "status", operator: "eq", value: "paid" }] }
    const ranges = [{ type: "calendar", unit: "day", offset: 0 }, { type: "calendar", unit: "day", offset: -1 },
        { type: "rolling", unit: "day", count: 7 }, { type: "rolling", unit: "day", count: 30 }]
    const proposed = ranges.map((range, i) => i < 2 ? { type: "fixed", from: shiftDay(today, -i), to: shiftDay(today, -i) } : range)
    const additions = proposed.map((range, i) => ({ type: "component.add", component: {
        id: "m" + i, title: ["今天", "昨天", "最近7天", "最近30天"][i], type: "count", queryId: "stats", period: { field: "created_at", range },
    } }))
    const workspace = chatToolReply({}, "describe_workspace")
    workspace.choices[0]!.message.tool_calls.push({ ...chatToolReply({}, "list_datasets").choices[0]!.message.tool_calls[0]!, id: "also" })
    const dataset = chatToolReply(target, "describe_dataset")
    const capabilities = chatToolReply({ category: "component" }, "list_workspace_capabilities")
    dataset.choices[0]!.message.tool_calls.push({ ...capabilities.choices[0]!.message.tool_calls[0]!, id: "also" })
    const replies = [
        chatToolReply(target, "describe_dataset"), chatToolReply({ ...target, mode: "rows", fields, controls }, "query_dataset"),
        chatToolReply({ actions: [{ kind: "add", outputs: additions.map(() => "count") }] }, "plan_workspace"),
        workspace, dataset,
        chatToolReply({ mode: "operations", presentation: "live", candidate: { operations: [{ type: "query.add", query }, ...additions] } }, "propose_workspace"),
    ]
    const bytes: number[] = []
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        bytes.push(Buffer.byteLength(String(init.body)))
        return Response.json(replies.shift())
    })
    const model = new ConfiguredWorkspaceModel({ provider: "deepseek", baseUrl: "https://model.test", model: "test", apiKey: "test" })
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id, name: "Sample", engine: "sqlite" }), isScopeCurrent: () => true,
        describe: async () => ({ preferences: emptyDatasourcePreferences(), warnings: [], tables: [
            { name: table, columns: [{ name: "id", type: "TEXT", primaryKeyPosition: 1, nullable: false },
                { name: "status", type: "TEXT", comment: "paid 为支付成功" }, { name: "created_at", type: "DATETIME" },
                ...Array.from({ length: 14 }, (_, i) => ({ name: "other_" + i, type: "TEXT" }))] },
            { name: "payments", columns: [{ name: "payment_id", type: "TEXT" }] },
        ] }),
    }, () => model)
    const current = assertDraft(await assistant.turn(assistantInput({ instruction, datasourceIds: [id] }), turnOptions))
    const task = assistantInput({ instruction: "还需要做几个统计总数的 今天订单、昨天订单、最近7天、最近30天，我们只需要那种支付成功的。", datasourceIds: [id], current })
    task.continuation = { previousInstruction: instruction }
    const draft = assertDraft(await assistant.turn(task, turnOptions))
    assert.deepEqual(draft.components[0], current.components[0])
    assert.deepEqual(draft.components.slice(1).map(c => c.type === "count" && c.queryId === "stats" && c.period?.range), proposed)
    assert.deepEqual(draft.queries.find(q => q.id === "stats")?.filters, query.filters)
    assert.equal(draft.queries.find(q => q.id === "stats")?.aggregates, undefined)
    assert.equal(draft.queries.length, 2)
    assert.equal(bytes.length, 6)
    t.diagnostic("SDK request bytes " + bytes.join(" + "))
    // Same synthetic inputs and mocked replies were 78,614 and 101,495 bytes before compaction.
    assert.ok(bytes.slice(0, 2).reduce((sum, n) => sum + n, 0) < 77_000)
    assert.ok(bytes.slice(2).reduce((sum, n) => sum + n, 0) < 96_000)
})
