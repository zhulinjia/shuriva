import { strict as assert } from "node:assert"
import { test } from "node:test"
import { z } from "zod"
import { asSchema } from "ai"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { TurnBudget } from "../../server/ai/model-budget.js"
import { WorkspaceTools } from "../../server/ai/workspace-tools.js"
import { proposalControlSchema } from "../../server/ai/schemas/control-intent.js"
import { workspaceContract } from "../../server/ai/schemas/proposal-parameters.js"
import { ConfiguredWorkspaceModel } from "../../server/ai/provider.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"
import { parameterHelp } from "../../server/ai/tools/compact-parameters.js"
import { declarations } from "../../server/ai/tools/declarations.js"
import { planningTools, withDeliveryTargets } from "../../server/ai/tools/planning.js"
import { WORKSPACE_SYSTEM_PROMPT } from "../../server/ai/prompt.js"
import { readFileSync } from "node:fs"

const options = { signal: new AbortController().signal, sources: [], getDataset: () => undefined }
const extension = {
    name: "calendar_info", description: "读取可用日历的编号。",
    inputSchema: z.strictObject({ calendar: z.string().min(1) }),
    execute() { return { ok: true as const, data: { count: 1 } } },
}

async function proposalShape(registry: WorkspaceTools) {
    const { definitions, ...schema } = await asSchema(registry.forStep().propose_workspace!.inputSchema).jsonSchema
    return JSON.parse(JSON.stringify(schema, (_, value) => {
        if (!value?.$ref) return value
        const target = definitions?.[value.$ref.split("/").at(-1)]
        assert.ok(target)
        return target
    })).properties.candidate
}

test("the directory overview retains all component types and never replaces validation or subsequent detail", async () => {
    const registry = new WorkspaceTools({ ...options, propose: () => assert.fail("unvalidated candidate") })
    const tools = registry.forStep()
    const overview = await withDeliveryTargets(tools, true)
    const detailed = await withDeliveryTargets(tools)
    assert.deepEqual(Object.keys(overview), Object.keys(detailed))
    assert.ok(overview.list_workspace_capabilities)
    const shape = async (set: typeof tools) => JSON.parse(JSON.stringify(await asSchema(set.propose_workspace!.inputSchema).jsonSchema))
    const first = await shape(overview)
    const next = await shape(detailed)
    assert.ok(Buffer.byteLength(JSON.stringify(first)) < Buffer.byteLength(JSON.stringify(next)))
    const items = (schema: typeof next) => schema.properties.candidate.properties.components.items.properties
    assert.deepEqual(items(first).type, items(next).type)
    assert.ok(!items(first).controls && items(next).controls)
    assert.ok(first.properties.targets && next.properties.targets)
    assert.equal(registry.run("propose_workspace", { mode: "create", candidate: {
        version: 2, title: "测试", queries: [], components: [{ type: "table", undeclared: true }],
    } }).ok, false)
    assert.deepEqual(await shape(await withDeliveryTargets(registry.forStep())), next)
})

test("unfocused creation and edits expose the same exact nested controls and shared constraints", async () => {
    const { $schema: _schema, ...full } = await asSchema(proposalControlSchema).jsonSchema
    const inner = JSON.parse(JSON.stringify(full, (key, v) => key === "description" ? undefined : v))
    assert.equal(inner.additionalProperties, false)
    assert.ok(inner.properties.operator.enum.length)
    const command = { ...options, propose: () => [] }
    const creation = await proposalShape(new WorkspaceTools(command))
    const components = creation.properties.components.items.properties
    const check = (fields: typeof components) => {
        assert.deepEqual(fields.controls, { type: "array", maxItems: 8, items: inner })
        const { description: _hint, ...pageFilters } = fields.pageFilters
        assert.deepEqual(pageFilters, { type: "array", minItems: 1, maxItems: 8, items: inner })
    }
    check(components)
    assert.equal(components.layout.additionalProperties, false)
    assert.equal(components.fieldLabels.items.additionalProperties, false)
    assert.equal(components.kpi.additionalProperties, false)
    const edit = await proposalShape(new WorkspaceTools({ ...command, target: "edit" }))
    const operation = edit.anyOf[0].properties.operations.items.properties
    check(edit.anyOf[1].properties.components.items.properties)
    check(operation.component.properties)
    for (const key of ["controls", "pageFilters"]) {
        assert.deepEqual(operation.changes.properties[key].anyOf, [components[key], { type: "null" }])
    }
})

test("a malformed property is rejected by both the outline and the executable proposal", () => {
    const contract = workspaceContract({ target: "new", sqlSources: [{ id: "demo", tables: [] }], apiSources: [],
        evidence: new Set(), componentOnly: false, partialEdit: false, standaloneOnly: false, append: false })
    assert.ok("outline" in contract && contract.outline)
    const create = (extra: object) => ({ mode: "create", candidate: {
        version: 2, title: "记录", queries: [
            { id: "q", datasourceId: "00000000-0000-4000-8000-000000000001", sql: "SELECT ref, stage FROM sample" },
        ],
        components: [{ type: "table", id: "list", title: "记录", queryId: "q", controls: [
            { field: "ref", operator: "contains", ...extra }, { field: "stage", operator: "eq", ...extra },
        ] }],
    } })
    for (const schema of [contract.inputSchema, contract.outline]) {
        assert.ok(schema.safeParse(create({})).success)
        const invalid = schema.safeParse(create({ invented: true }))
        assert.equal(invalid.success, false)
        assert.deepEqual(invalid.error?.issues.map(i => [i.code, i.path]),
            [0, 1].map(i => ["unrecognized_keys", ["candidate", "components", 0, "controls", i]]))
    }
})

test("only successful contract lookups expand this turn's outline and never grant operations", async () => {
    const setup = { ...options, propose: () => [] }
    const registry = new WorkspaceTools(setup)
    const tool = "list_workspace_capabilities"
    const base = await proposalShape(registry)
    const components = base.properties.components.items.properties
    assert.equal(components.panel, undefined)
    assert.equal(registry.run(tool, { contract: "component.table", extra: true }).ok, false)
    assert.deepEqual(await proposalShape(registry), base)
    assert.equal(registry.run(tool, { contract: "component.table" }).ok, true)
    const focused = await proposalShape(registry)
    assert.equal(focused.properties.components.items.properties.panel.additionalProperties, false)
    assert.deepEqual(focused.properties.components.items.properties.controls, components.controls)
    assert.equal(focused.properties.apiActions, undefined)
    assert.deepEqual(await proposalShape(new WorkspaceTools(setup)), base)
    const edit = new WorkspaceTools({ ...setup, target: "edit" })
    assert.equal(edit.run(tool, { contract: "operation.component.update" }).ok, true)
    const selected = await proposalShape(edit)
    const changes = selected.anyOf[0].properties.operations.items.properties.changes.properties
    assert.ok(changes.filters && changes.controls && changes.pageFilters)
    assert.equal(changes.columns, undefined, "large nested shapes stay in on-demand help")
    const size = JSON.stringify(await asSchema(edit.forStep().propose_workspace!.inputSchema).jsonSchema)
    assert.ok(Buffer.byteLength(size) < 8000)
})

test("the shared prompt can name native reads and replanning while transport stays tool-agnostic", () => {
    const registry = new WorkspaceTools({
        ...options, sources: [{ id: "source", tables: [] }], observedColumns: () => undefined, propose: () => [],
        describeWorkspace: () => ({}), describeSql: () => ({ ok: false, code: "unavailable", message: "" }),
    })
    registry.run("describe_workspace", {})
    const all = { ...registry.forStep(), ...planningTools("plan", true), ...planningTools("labels"), ...planningTools("source") }
    const provider = readFileSync(new URL("../../server/ai/provider.ts", import.meta.url), "utf8")
    const help = Object.entries(all).map(([name, tool]) => [name, JSON.stringify([
        tool.description, asSchema(tool.inputSchema).jsonSchema,
    ])] as const)
    // needs_input and distinct_colors are status/display literals, not tool names.
    const advice = WORKSPACE_SYSTEM_PROMPT.replace(/\b(?:describe_workspace|list_workspace_capabilities|propose_workspace|propose_sql|validate_query|repair_proposal|replan|inspect_field|update_task_progress|read_task_progress|recall_results|needs_input|distinct_colors)\b/g, "")
    for (const name of Object.keys(all)) {
        assert.ok(!advice.includes(name), name)
        assert.ok(!provider.includes('"' + name + '"'), name)
        for (const [other, content] of help) {
            if (other !== name) assert.ok(!content.includes(name), other + " depends on " + name)
        }
    }
    assert.doesNotMatch(advice, /[{}]|candidateSchemas|targetId|editPlan|\b[A-Za-z]+_[A-Za-z]+\b/)
    assert.doesNotMatch(JSON.stringify(asSchema(all.plan_workspace!.inputSchema).jsonSchema), /"links"|linkFromId/)
})

test("the model sees an exact, callable list of parameter contracts before discovery", async () => {
    const registry = new WorkspaceTools(options)
    const schema = await asSchema(registry.forStep().list_workspace_capabilities!.inputSchema).jsonSchema
    const contract = schema.properties?.contract
    assert.ok(contract && typeof contract !== "boolean" && contract.enum?.length)
    for (const name of ["component.table", "operation.component.update", "plan.update", "query"]) {
        assert.ok(contract.enum.includes(name))
    }
    for (const name of contract.enum) {
        const check = new WorkspaceTools(options).run("list_workspace_capabilities", { contract: name })
        assert.ok(check.ok, String(name))
    }
    assert.equal(registry.run("list_workspace_capabilities", { contract: "missing" }).ok, false)
})

test("an extension uses the same validation, isolation, cancellation and budget as built-ins", () => {
    const controller = new AbortController()
    const budget = new TurnBudget({ ...defaultAssistantLimits, toolCalls: 8 })
    const registry = new WorkspaceTools({ ...options, signal: controller.signal, budget }, [extension])
    assert.equal(registry.tools[extension.name]?.execute, undefined)
    assert.equal(new WorkspaceTools(options).tools[extension.name], undefined)
    assert.throws(() => new WorkspaceTools(options, [extension, extension]))
    assert.throws(() => new WorkspaceTools(options, [{ ...extension, name: "finish_turn" }]))
    assert.throws(() => new WorkspaceTools(options, [{ ...extension, name: "replan" }]))
    assert.equal(registry.run(extension.name, { calendar: "a", extra: 1 }).ok, false)
    for (let i = 1; i < budget.limits.toolCalls!; i++) assert.deepEqual(registry.run(extension.name, { calendar: "a" }), extension.execute())
    assert.equal(registry.remainingCalls, 0)
    assert.equal(registry.run(extension.name, { calendar: "a" }).ok, false)
    controller.abort()
    assert.throws(() => registry.run(extension.name, {}), { name: "AbortError" })
})

test("discovery keeps a stable model contract and separate count scope", () => {
    const setup = { ...options, propose: () => [], describeWorkspace: () => ({}) }
    const registry = new WorkspaceTools(setup)
    const shape = (tools: ReturnType<WorkspaceTools["forStep"]>) =>
        JSON.stringify(asSchema(tools.propose_workspace!.inputSchema).jsonSchema)
    const initial = shape(registry.forStep())
    assert.match(initial, /component\.add/)
    assert.match(initial, /query\.replace/)
    assert.equal(registry.run("describe_workspace", { unexpected: true }).ok, false)
    assert.equal(shape(registry.forStep()), initial)
    assert.equal(registry.run("describe_workspace", {}).ok, true)
    assert.equal(shape(registry.forStep()), initial)
    assert.equal(shape(new WorkspaceTools(setup).forStep()), initial)
    assert.deepEqual(JSON.parse(initial).properties.mode.enum, ["operations", "create", "replace"])
    assert.equal(JSON.parse(shape(new WorkspaceTools({ ...setup, target: "count" }).forStep())).properties.mode.const, "count")
    assert.match(initial, /chartType/)
})

test("a different selected table allows insertion or independent creation before and after discovery", () => {
    const registry = new WorkspaceTools({
        ...options, target: "insert", propose: () => [], describeWorkspace: () => ({ insertionOnly: true }),
    })
    const shape = (tools: ReturnType<WorkspaceTools["forStep"]>) =>
        JSON.parse(JSON.stringify(asSchema(tools.propose_workspace!.inputSchema).jsonSchema)).properties
    const assertDestinations = () => {
        const schema = shape(registry.forStep())
        assert.deepEqual(schema.mode.enum.sort(), ["create", "operations"])
        assert.equal(schema.independent.const, true)
    }
    assertDestinations()
    assert.ok(registry.run("describe_workspace", {}).ok)
    assertDestinations()
    assert.doesNotMatch(JSON.stringify(shape(registry.forStep())), /component\.rename|component\.remove|query\.replace/)
})

test("all candidate modes omit obsolete triggers and owner-only bindings, including corrections", () => {
    for (const target of ["new", "edit", "insert", "count"] as const) {
        const tools = new WorkspaceTools({ ...options, target, propose: () => [], describeWorkspace: () => ({}) })
        tools.run("describe_workspace", {})
        const schema = asSchema(tools.forStep().propose_workspace!.inputSchema).jsonSchema
        assert.doesNotMatch(JSON.stringify(schema), /"(links|filtersFrom|openPanel|subview)"/)
        assert.match(JSON.stringify(schema), /\bkpi\b/)
    }
})

test("a new read can be selected from the live catalog without changes to the provider", async t => {
    const registry = new WorkspaceTools(options, [extension])
    const args = { calendar: "one" }
    const expected = { kind: "call", tool: extension.name, args }
    const requests: string[] = []
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        requests.push(String(init.body))
        return Response.json(requests.length === 1 ? chatToolReply(args, extension.name) : chatToolReply(expected, "assistant_step"))
    })
    for (const provider of ["deepseek", "custom"] as const) {
        const model = new ConfiguredWorkspaceModel({ provider, baseUrl: "https://model.test", model: "test", apiKey: "test-internal-key" })
        const decision = await model.request({}, { signal: options.signal, tools: registry.tools, beforeSend() {} })
        assert.deepEqual(decision, expected)
        assert.equal(registry.remainingCalls, Infinity)
        const serialized = requests.at(-1)!
        assert.ok(serialized.includes(extension.description))
        const body = JSON.parse(serialized)
        const catalog = provider === "deepseek" ? body.tools.map((item: { function: unknown }) => item.function)
            : JSON.parse(body.messages[1].content).toolCatalog
        const { parameters } = catalog.find((item: { name: string }) => item.name === extension.name)
        assert.equal(parameters.properties.calendar.type, "string")
        assert.deepEqual(parameters.required, ["calendar"])
        assert.ok(!serialized.includes("test-internal-key"))
    }
})

test("an arbitrary dedicated task cannot return a conversational answer", async t => {
    const finish = { blocks: [{ kind: "text", text: "done" }] }
    const replies = [chatToolReply(finish, "finish_turn"), chatToolReply({ kind: "finish", ...finish }, "assistant_step")]
    const sent: string[] = []
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        sent.push(String(init.body))
        return Response.json(replies.shift())
    })
    for (const provider of ["deepseek", "custom"] as const) {
        const model = new ConfiguredWorkspaceModel({ provider, baseUrl: "https://model.test", model: "test", apiKey: "test" })
        await assert.rejects(model.planEdit({}, { signal: options.signal, tools: declarations([extension]), beforeSend() {} }),
            { reason: /^ai_invalid_(tool_call|response)$/ })
    }
    assert.deepEqual(JSON.parse(sent[0]!).tools.map((item: { function: { name: string } }) => item.function.name), [extension.name])
    assert.deepEqual(Object.keys(planningTools("labels")), ["name_fields"])
    assert.deepEqual(Object.keys(planningTools("source")), ["write_transform"])
    assert.deepEqual(Object.keys(planningTools("plan")), ["plan_workspace"])
})

test("the caller alone enables a native batch for a dedicated task", async t => {
    const reply = chatToolReply({ calendar: "one" }, extension.name)
    const calls = reply.choices[0]!.message.tool_calls
    calls.push({ ...calls[0]!, id: "second", function: { name: extension.name, arguments: JSON.stringify({ calendar: "two" }) } })
    t.mock.method(globalThis, "fetch", async () => Response.json(reply))
    const model = new ConfiguredWorkspaceModel({ provider: "deepseek", baseUrl: "https://model.test", model: "test", apiKey: "test" })
    const dedicated = { signal: options.signal, tools: declarations([extension]), beforeSend() {} }
    await assert.rejects(model.planEdit({}, dedicated), { reason: "ai_invalid_tool_call" })
    await assert.rejects(model.request({}, { ...dedicated, allowBatch: false }), { reason: "ai_invalid_tool_call" })
    assert.deepEqual(await model.planEdit({}, { ...dedicated, allowBatch: true }), {
        kind: "metadata", calls: ["one", "two"].map(calendar => ({ kind: "call", tool: extension.name, args: { calendar } })),
    })
})

test("on-demand parameter help preserves nested constraints, references, required and optional keys", () => {
    const doc = parameterHelp({ type: "object", additionalProperties: false, required: ["values"], properties: {
        values: { type: "array", minItems: 1, items: { $ref: "#/definitions/field" } },
        note: { type: "string", maxLength: 80, description: "说明" },
    }, definitions: { field: { type: "string", enum: ["a", "b"] } } })
    assert.deepEqual(doc.parameters, {
        values: { schema: ["#field"], minItems: 1 },
        "note?": { schema: "string", maxLength: 80, description: "说明" },
    })
    assert.deepEqual(doc.definitions, { field: { enum: ["a", "b"] } })
})
