import { strict as assert } from "node:assert"
import { test } from "node:test"
import { z } from "zod"
import { asSchema } from "ai"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { TurnBudget } from "../../server/ai/model-budget.js"
import { WorkspaceTools } from "../../server/ai/workspace-tools.js"
import { ConfiguredWorkspaceModel } from "../../server/ai/provider.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"
import { declarations } from "../../server/ai/tools/declarations.js"
import { planningTools } from "../../server/ai/tools/planning.js"
import { WORKSPACE_SYSTEM_PROMPT } from "../../server/ai/prompt.js"
import { readFileSync } from "node:fs"

const options = { signal: new AbortController().signal, sources: [], getDataset: () => undefined }
const extension = {
    name: "calendar_info", description: "读取可用日历的编号。",
    inputSchema: z.strictObject({ calendar: z.string().min(1) }),
    execute() { return { ok: true as const, data: { count: 1 } } },
}

test("global instructions and transport remain independent of the installed workspace tools", () => {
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
    for (const name of Object.keys(all)) {
        assert.ok(!WORKSPACE_SYSTEM_PROMPT.includes(name), name)
        assert.ok(!provider.includes('"' + name + '"'), name)
        for (const [other, content] of help) {
            if (other !== name) assert.ok(!content.includes(name), other + " depends on " + name)
        }
    }
    assert.doesNotMatch(WORKSPACE_SYSTEM_PROMPT, /[{}]|candidateSchemas|targetId|editPlan|\b[A-Za-z]+_[A-Za-z]+\b/)
    assert.doesNotMatch(JSON.stringify(asSchema(all.plan_workspace!.inputSchema).jsonSchema), /"links"|linkFromId/)
})

test("an extension uses the same validation, isolation, cancellation and budget as built-ins", () => {
    const controller = new AbortController()
    const budget = new TurnBudget({ ...defaultAssistantLimits, toolCalls: 8 })
    const registry = new WorkspaceTools({ ...options, signal: controller.signal, budget }, [extension])
    assert.equal(registry.tools[extension.name]?.execute, undefined)
    assert.equal(new WorkspaceTools(options).tools[extension.name], undefined)
    assert.throws(() => new WorkspaceTools(options, [extension, extension]))
    assert.throws(() => new WorkspaceTools(options, [{ ...extension, name: "finish_turn" }]))
    assert.equal(registry.run(extension.name, { calendar: "a", extra: 1 }).ok, false)
    for (let i = 1; i < budget.limits.toolCalls!; i++) assert.deepEqual(registry.run(extension.name, { calendar: "a" }), extension.execute())
    assert.equal(registry.remainingCalls, 0)
    assert.equal(registry.run(extension.name, { calendar: "a" }).ok, false)
    controller.abort()
    assert.throws(() => registry.run(extension.name, {}), { name: "AbortError" })
})

test("candidate shape discovery is evidence driven, turn local and repair specific", () => {
    const setup = { ...options, propose: () => [], describeWorkspace: () => ({}) }
    const registry = new WorkspaceTools(setup)
    const shape = (tools: ReturnType<WorkspaceTools["forStep"]>) =>
        JSON.stringify(asSchema(tools.propose_workspace!.inputSchema).jsonSchema)
    const initial = shape(registry.forStep())
    assert.doesNotMatch(initial, /table\.columns|component\.add|chartType/)
    assert.equal(registry.run("describe_workspace", { unexpected: true }).ok, false)
    assert.equal(shape(registry.forStep()), initial)
    assert.equal(registry.run("describe_workspace", {}).ok, true)
    assert.match(shape(registry.forStep()), /component\.add/)
    assert.equal(shape(new WorkspaceTools(setup).forStep()), initial)
    const retry = registry.forStep("propose_workspace", "replace")
    assert.deepEqual(Object.keys(retry), ["propose_workspace"])
    assert.doesNotMatch(shape(retry), /component\.add/)
    assert.equal(JSON.parse(shape(retry)).properties.mode.const, "replace")
    assert.equal(JSON.parse(shape(new WorkspaceTools({ ...setup, target: "count" }).forStep())).properties.mode.const, "count")
    assert.match(shape(retry), /chartType/)
    assert.deepEqual(Object.keys(registry.forStep("unavailable")), [])
})

test("all candidate modes omit obsolete triggers and owner-only bindings, including corrections", () => {
    for (const target of ["new", "edit", "insert", "count"] as const) {
        const tools = new WorkspaceTools({ ...options, target, propose: () => [], describeWorkspace: () => ({}) })
        tools.run("describe_workspace", {})
        for (const mode of [undefined, "operations", "replace", "create", "count"]) {
            const schema = asSchema(tools.forStep("propose_workspace", mode).propose_workspace!.inputSchema).jsonSchema
            assert.doesNotMatch(JSON.stringify(schema), /"(links|filtersFrom|openPanel|subview)"/)
            assert.match(JSON.stringify(schema), /"kpi"/)
        }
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
