import { queryOperation } from "../../shared/schemas/workspace-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { asSchema, type JSONSchema7 } from "ai"

import { ConfiguredWorkspaceModel } from "../../server/ai/provider.js"
import { editPlanSchema, type EditPlan } from "../../server/workspaces/editing/schemas/edit-plan.js"
import { planningTools } from "../../server/ai/tools/planning.js"
import { componentContracts, operationContracts, modelOperations } from "../../server/ai/schemas/proposal-parameters.js"
import { modelReadSchema } from "../../server/ai/schemas/workspace-tool-input.js"
import { metadataRead } from "../../server/ai/turn-reads.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { WorkspaceTools } from "../../server/ai/workspace-tools.js"
import { workspaceDocumentSchema, workspaceProposalSchema } from "../../shared/schemas/workspace.js"
import { fixtureSchema, assistantInput, assertDraft, turnOptions } from "../fixtures/assistant-input.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"

const signal = new AbortController().signal
const options = { describeSql: () => ({ ok:false as const, code:"invalid_input" as const, message:"denied" }), signal, sources: [{ id: randomUUID(), engine: "sqlite" as const, tables: [] }], getDataset: () => undefined, propose: () => [], describeWorkspace: () => ({}), observedColumns: () => undefined }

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

function projected(raw: JSONSchema7) {
    return JSON.parse(JSON.stringify(raw, (_key, value) => {
        if (value?.format === "uuid") {
            const { pattern: _, ...uuid } = value
            return uuid
        }
        return value
    }))
}

test("proposal outlines include the SQL and editing vocabulary without sending all variants on every request", async () => {
    const registry = new WorkspaceTools(options)
    const querySchema = await asSchema(registry.forStep().propose_sql!.inputSchema).jsonSchema
    assert.deepEqual(expand(querySchema).properties.destination.enum, ["query", "mutation"])
    for (const target of ["new", "edit", "insert", "count"] as const) {
        const tools = new WorkspaceTools({ ...options, target }).forStep()
        const schema = await asSchema(tools.propose_workspace!.inputSchema).jsonSchema
        const shape = expand(schema)
        assert.equal(shape.type, "object")
        const text = JSON.stringify(schema)
        assert.ok(Buffer.byteLength(text) < 6000)
        if (target === "edit") {
            assert.match(text, /query\.replace/)
            assert.match(text, /datasourceId.*sql/)
            for (const operation of operationContracts) assert.ok(text.includes(operation.shape.type.value))
            for (const component of componentContracts) assert.ok(text.includes(component.shape.type.value))
            assert.equal(shape.allOf.length, 2)
        }
        if (target === "new" || target === "count") assert.equal(shape.properties.mode.const, target === "new" ? "create" : "count")
    }
    assert.equal(modelOperations.safeParse({ operations: [{ type: "query.replace", query: { id: "q", sql: "SELECT x" } }] }).success, false)
})

// Independently reconstruct the contract from the same compact help the model
// sees. Any new representation or omitted constraint must fail this comparison.
function restoreHelp(value: unknown): JSONSchema7 {
    if (typeof value === "string") return value.startsWith("#")
        ? { $ref: "#/definitions/" + value.slice(1) } : { type: value as JSONSchema7["type"] }
    if (Array.isArray(value)) return { type: "array", items: restoreHelp(value[0]) }
    assert.ok(value && typeof value === "object")
    if ("schema" in value) {
        const { schema, ...rules } = value
        return { ...restoreHelp(schema), ...rules }
    }
    if ("const" in value) return { type: typeof value.const, ...value } as JSONSchema7
    if ("enum" in value && Array.isArray(value.enum)) return { type: typeof value.enum[0], enum: value.enum } as JSONSchema7
    if ("oneOf" in value && Array.isArray(value.oneOf)) return { oneOf: value.oneOf.map(restoreHelp) }
    if ("anyOf" in value && Array.isArray(value.anyOf)) return { anyOf: value.anyOf.map(restoreHelp) }
    if ("additionalProperties" in value || "type" in value && Array.isArray(value.type)) return value as JSONSchema7
    const required = Object.keys(value).filter(key => !key.endsWith("?"))
    const properties = Object.fromEntries(Object.entries(value).map(([key, field]) => [key.replace(/\?$/, ""), restoreHelp(field)]))
    return { type: "object", properties, ...(required.length && { required }), additionalProperties: false }
}

test("detailed parameter discovery is lossless, isolated, and does not count as evidence", async () => {
    const catalog = [
        ["query", modelReadSchema], ["actions", workspaceProposalSchema.shape.actions],
        ...componentContracts.map(entry => ["component." + entry.shape.type.value, entry] as const),
        ...operationContracts.map(entry => ["operation." + entry.shape.type.value, entry] as const),
        ...editPlanSchema.shape.actions.element.options.map(entry => ["plan." + entry.shape.kind.value, entry] as const),
    ] as const
    const keys = new Set<string>()
    const tool = "list_workspace_capabilities"
    for (const [contract, input] of catalog) {
        const registry = new WorkspaceTools({ ...options, recordAction: () => assert.fail("unexpected action") })
        const result = registry.run(tool, { contract })
        assert.ok(result.ok, contract)
        const data = result.data as { contract: string; parameters: unknown; definitions?: Record<string, unknown> }
        assert.equal(data.contract, contract)
        const restored = restoreHelp(data.parameters)
        restored.$schema = "http://json-schema.org/draft-07/schema#"
        if (data.definitions) restored.definitions = Object.fromEntries(
            Object.entries(data.definitions).map(([name, item]) => [name, restoreHelp(item)]))
        assert.deepEqual(expand(restored), projected(await asSchema<unknown>(input).jsonSchema), contract)
        keys.add(metadataRead(tool, { contract })!.key)
    }
    assert.equal(keys.size, catalog.length)
    const registry = new WorkspaceTools(options)
    assert.equal(registry.run(tool, { contract: "__proto__" }).ok, false)
    assert.equal(registry.run(tool, { contract: "query", sourceId: randomUUID() }).ok, false)
    assert.equal(registry.run(tool, { contract: "plan.rename", extra: true }).ok, false)
})

test("planning declarations outline each action without bypassing Zod refinements", async () => {
    const plan = asSchema(planningTools("plan").plan_workspace!.inputSchema)
    const original = await asSchema(editPlanSchema).jsonSchema
    const compact = await plan.jsonSchema
    const guide = expand(compact).properties.actions.items
    assert.deepEqual(guide.properties.kind.enum, editPlanSchema.shape.actions.element.options.map(action => action.shape.kind.value))
    assert.match(guide.description, /kind=update,targetId,.*aspect=query/)
    assert.ok(Buffer.byteLength(JSON.stringify(compact)) < Buffer.byteLength(JSON.stringify(original)) * 0.25)
    // Raw provider arguments reach the turn validator so it can report
    // the failing action without exposing the rejected payload.
    assert.equal(plan.validate, undefined)
    assert.equal(editPlanSchema.safeParse({ actions: [{ kind: "update", targetId: "a", aspect: "query" }] }).success, true)
    assert.equal(editPlanSchema.safeParse({ actions: [{ kind: "add", outputs: ["count", "count"] }] }).success, true)
    assert.equal(editPlanSchema.safeParse({ actions: [{ kind: "add", outputs: ["count"], population: "all" }] }).success, false)
})

test("workspace exploration can inspect an individual query without repeating the full document", () => {
    const registry = new WorkspaceTools({ ...options, describeWorkspace: queryId => ({ queryId }) })
    const args = { queryId: "q2" }
    assert.deepEqual(registry.run("describe_workspace", args), { ok: true, data: args })
    assert.notEqual(metadataRead("describe_workspace", args)?.key, metadataRead("describe_workspace", {})?.key)
    assert.notEqual(metadataRead("describe_workspace", args)?.key, metadataRead("describe_workspace", { queryId: "q1" })?.key)
    assert.equal(registry.run("describe_workspace", { queryId: "q", datasourceId: "other" }).ok, false)
})

test("a native plan with a missing property is rejected inside the turn and only the corrected plan can apply", async t => {
    const id = randomUUID()
    const current = workspaceDocumentSchema.parse({
        version: 2, title: "Directory", queries: [{ operation: queryOperation, id: "q", datasourceId: id, table: "directory",sql:"SELECT name FROM directory", fields: ["name"] }],
        components: [{ type: "table", id: "list", queryId: "q", title: "Names" }],
    })
    const plans = [
        { kind: "rename", targetId: "list" },
        { kind: "rename", targetId: "list", title: "姓名" },
    ]
    const requests: string[] = []
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        requests.push(JSON.parse(String(init.body)).messages.at(-1).content)
        const delivery = requests.length === 1 ? { goal: "edit", requirements: [{ requirement: "标题改成姓名" }] } : undefined
        return Response.json(chatToolReply({ delivery, actions: [plans.shift()] }, "plan_workspace"))
    })
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id, name: "Sample", engine: "sqlite" }), isScopeCurrent: () => true,
        describe: async () => fixtureSchema({ warnings: [],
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
    const shape = async (actions: EditPlan["actions"]) => {
        const tool = registry.forStep({ actions }).propose_workspace!
        return expand(await asSchema(tool.inputSchema).jsonSchema)
    }
    const controls: EditPlan["actions"][number] = { kind: "update", targetId: "list", aspect: "controls" }
    const singleQuery = await shape([{ ...controls, aspect: "query" }])
    const replacement = singleQuery.properties.candidate.properties.operations.items
    assert.equal(replacement.properties.type.const, "query.replace")
    assert.match(replacement.properties.query.description, /sql/)
    assert.ok(Buffer.byteLength(JSON.stringify(singleQuery)) < 2000)
    const list = await shape([controls])
    assert.equal(list.properties.mode.const, "operations")
    const op = list.properties.candidate.properties.operations.items
    assert.equal(op.properties.type.const, "component.update")
    assert.deepEqual(Object.keys(op.properties.changes.properties), ["controls"])
    assert.match(JSON.stringify(op), /"operator"/)
    assert.doesNotMatch(JSON.stringify(op), /"intent"/)
    assert.doesNotMatch(JSON.stringify(op), /"query\.add"/)
    const multi = await shape([{ ...controls, aspect: "countFilters" }, { ...controls, aspect: "period" }])
    const changes = multi.properties.candidate.properties.operations.items.properties.changes
    assert.deepEqual(Object.keys(changes.properties).sort(), ["filters", "period"])
    assert.equal(changes.additionalProperties, false)
    assert.match(JSON.stringify(await shape([controls, { ...controls, aspect: "binding" }])), /"query\.add"/)
})

test("focused add contracts cover every planned component and never narrow another step", async () => {
    const registry = new WorkspaceTools(options)
    const plan: EditPlan = { actions: [{ kind: "add", outputs: ["metric", "count", "line"] }] }
    const shape = async (editPlan?: EditPlan) =>
        JSON.stringify(await asSchema(registry.forStep(editPlan).propose_workspace!.inputSchema).jsonSchema)
    const direct = await shape(plan)
    registry.run("describe_workspace", {})
    const all = await shape()
    const focused = await shape(plan)
    assert.equal(focused, direct)
    assert.match(focused, /type=metric/)
    assert.match(focused, /type=count/)
    assert.match(focused, /type=chart/)
    assert.doesNotMatch(focused, /table\.columns|component\.remove/)
    assert.equal(await shape({ actions: [{ kind: "add", outputs: ["table"] }] }), all)
    assert.equal(await shape({ actions: [{ kind: "add", outputs: Array.from({ length: 21 }, () => "metric" as const) }] }), all)
    assert.equal(await shape({ actions: [...plan.actions, { kind: "update", aspect: "columns", targetId: "t" }] }), all)
    assert.ok(registry.forStep({ actions: [{ kind: "other" }] }).propose_sql)
    assert.equal(await shape(), all)
})

test("native and catalog providers receive complete tool-local definitions", async t => {
    const registry = new WorkspaceTools(options)
    registry.run("describe_workspace", {})
    const tools = registry.forStep()
    const checks = await Promise.all(["propose_workspace", "propose_sql"].map(async name =>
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
            const wireSchema = JSON.parse(JSON.stringify(expected,(key,value) => key === "propertyNames" && !JSON.stringify(parameters).includes("propertyNames") ? undefined : value))
            assert.deepEqual(expand(parameters), wireSchema)
        }
    }
})
