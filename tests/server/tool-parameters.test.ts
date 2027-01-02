import { queryOperation } from "../../shared/schemas/workspace-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { asSchema, type JSONSchema7 } from "ai"

import { ConfiguredWorkspaceModel } from "../../server/ai/provider.js"
import { componentContracts, publicOperationContracts, modelOperations } from "../../server/ai/schemas/proposal-parameters.js"
import { modelReadSchema } from "../../server/ai/schemas/workspace-tool-input.js"
import { metadataRead } from "../../server/ai/turn-reads.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { WorkspaceTools } from "../../server/ai/workspace-tools.js"
import { workspaceDocumentSchema, workspaceProposalSchema } from "../../shared/schemas/workspace.js"
import { layoutContainerSchema, layoutNodeSchema } from "../../shared/schemas/workspace-blocks/layout.js"
import { z } from "zod"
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
    const fullComponents = await Promise.all(componentContracts.map(component => asSchema<unknown>(component).jsonSchema))
    const fullBytes = Buffer.byteLength(JSON.stringify(fullComponents))
    for (const target of ["new", "edit", "insert", "count"] as const) {
        const tools = new WorkspaceTools({ ...options, target }).forStep()
        const schema = await asSchema(tools.propose_workspace!.inputSchema).jsonSchema
        const shape = expand(schema)
        assert.equal(shape.type, "object")
        const text = JSON.stringify(schema)
        assert.ok(Buffer.byteLength(text) < fullBytes, "An outline should be smaller than the detailed component catalog")
        if (target === "edit") {
            assert.match(text, /query\.replace/)
            assert.match(text, /datasourceId.*sql/)
            for (const operation of publicOperationContracts) assert.ok(text.includes(operation.shape.type.value))
            for (const component of componentContracts) assert.ok(text.includes(component.shape.type.value))
            const { create, replace, operations } = shape.properties
            assert.ok(create && !create.required.includes("title"))
            assert.deepEqual(create.properties.components.items.required, ["type"])
            assert.deepEqual(create.properties.queries.items.required, ["sql"])
            assert.ok(replace.required.includes("title"))
            assert.equal(operations.type, "array")
        }
        assert.ok(!["mode", "candidate", "independent", "presentation"].some(key => key in shape.properties))
        if (target === "new") assert.ok(shape.properties.create && !shape.properties.operations && !shape.properties.replace)
        if (target === "count") assert.ok(shape.properties.operations && !shape.properties.create && !shape.properties.replace)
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
        ["query", modelReadSchema], ["actions", workspaceProposalSchema.shape.actions], ["layout", layoutContainerSchema.out],
        ...componentContracts.map(entry => ["component." + entry.shape.type.value, entry] as const),
        ...publicOperationContracts.map(entry => ["operation." + entry.shape.type.value, "layout" in entry.shape
            ? z.strictObject({ ...entry.shape, layout: layoutNodeSchema.out }) : entry] as const),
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
        const expected = projected(await asSchema<unknown>(input).jsonSchema)
        // Recursive layout references must stay finite. Compare all named
        // definitions and their original edges without expanding the cycle.
        assert.deepEqual(expected.definitions ? restored : expand(restored), expected, contract)
        keys.add(metadataRead(tool, { contract })!.key)
    }
    assert.equal(keys.size, catalog.length)
    const registry = new WorkspaceTools(options)
    assert.equal(registry.run(tool, { contract: "__proto__" }).ok, false)
    assert.equal(registry.run(tool, { contract: "query", sourceId: randomUUID() }).ok, false)
    assert.equal(registry.run(tool, { contract: "plan.rename" }).ok, false)
})

test("the proposal declaration keeps raw edit errors available for correction and refuses retired wrappers", () => {
    const registry = new WorkspaceTools({ ...options, target: "edit", propose: () => assert.fail("invalid edit") })
    const tools = registry.forStep()
    assert.ok(!tools.plan_workspace && !tools.replan)
    assert.equal(asSchema(tools.propose_workspace!.inputSchema).validate, undefined)
    const operations = [{ type: "component.update", componentId: "list", changes: { title: "名称" } }]
    assert.equal(modelOperations.safeParse({ operations }).success, true)
    assert.equal(modelOperations.safeParse({ operations: [{ ...operations[0], changes: {} }] }).success, false)
    for (const args of [{ mode: "operations", candidate: { operations } }, { operations, presentation: "live" },
        { operations, independent: true }, { operations, version: 3 }, { operations, candidate: {} }]) {
        assert.equal(registry.run("propose_workspace", args).ok, false)
    }
})

test("workspace exploration can inspect an individual query without repeating the full document", () => {
    const registry = new WorkspaceTools({ ...options, describeWorkspace: queryId => ({ queryId }) })
    const args = { queryId: "q2" }
    assert.deepEqual(registry.run("describe_workspace", args), { ok: true, data: args })
    assert.notEqual(metadataRead("describe_workspace", args)?.key, metadataRead("describe_workspace", {})?.key)
    assert.notEqual(metadataRead("describe_workspace", args)?.key, metadataRead("describe_workspace", { queryId: "q1" })?.key)
    assert.equal(registry.run("describe_workspace", { queryId: "q", datasourceId: "other" }).ok, false)
})

test("a native edit with a missing property is rejected inside the turn and only its correction can apply", async t => {
    const id = randomUUID()
    const current = workspaceDocumentSchema.parse({
        version: 3, title: "Directory", queries: [{ operation: queryOperation, id: "q", datasourceId: id, table: "directory",sql:"SELECT name FROM directory", fields: ["name"] }],
        components: [{ type: "table", id: "list", queryId: "q", title: "Names" }],
    })
    const update = { type: "component.update", changes: { title: "姓名" } }
    const edits = [update, { ...update, componentId: "list" }]
    const requests: string[] = []
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        requests.push(JSON.parse(String(init.body)).messages.at(-1).content)
        return Response.json(chatToolReply({ operations: [edits.shift()] }, "propose_workspace"))
    })
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id, name: "Sample", engine: "sqlite" }), isScopeCurrent: () => true,
        describe: async () => fixtureSchema({ warnings: [],
            tables: [{ name: "directory", columns: [{ name: "name", type: "TEXT" }] }] }),
    }, () => new ConfiguredWorkspaceModel({ provider: "deepseek", baseUrl: "https://model.test", model: "test", apiKey: "test" }))
    const draft = assertDraft(await assistant.turn(assistantInput({ instruction: "标题改成姓名", current, datasourceIds: [id] }), turnOptions))
    assert.equal(requests.length, 2)
    const { validation } = JSON.parse(requests[1]!)
    assert.deepEqual(validation[0].path, ["candidate", "operations", 0, "componentId"])
    assert.match(validation[0].reason, /string/)
    assert.deepEqual(draft, { ...current, components: [{ ...current.components[0], title: "姓名" }] })
})

test("valid edits can be submitted without discovery and cannot be mixed with document branches", () => {
    const registry = new WorkspaceTools({ ...options, target: "edit" })
    const operations = [{ type: "component.update", componentId: "list", changes: { title: "名称" } }]
    const create = { queries: [{ datasourceId: options.sources[0]!.id, sql: "SELECT name FROM directory" }], components: [{ type: "table" }] }
    const check = (args: object) => registry.run("propose_workspace", args).ok
    assert.equal(check({ operations }), true)
    assert.equal(check({ create }), true)
    assert.equal(check({ create, operations }), false)
    assert.equal(check({}), false)
    assert.equal(check({ create: { ...create, version: 3 } }), false)
    assert.equal(check({ create, independent: true }), false)
    assert.equal(check({ operations, mode: "operations" }), false)
    assert.equal(check({ actions: [{ kind: "rename", targetId: "list", title: "名称" }] }), false)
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
