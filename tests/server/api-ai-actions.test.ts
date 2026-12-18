import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { asSchema } from "ai"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { createDatasourceModule } from "../../server/datasources/module.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { apiFixture, operation } from "../fixtures/api-origin.js"
import { assistantInput, finishDraft, toolCall, turnOptions } from "../fixtures/assistant-input.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"

async function setup(t: TestContext, engine: "rest" | "graphql", withRead = false) {
    const { app, calls, headers, storage, save, source } = await apiFixture(t, () => ({ result: "private-record" }))
    const { sources } = createDatasourceModule(storage, new WorkspaceStore(storage))
    t.after(() => sources.close())
    const write = operation({
        id: "sendInvite", name: "发出邀请", kind: "write", method: "POST", result: [], description: "提交邀请请求",
        root: engine === "graphql" ? "privateRoot" : undefined, path: engine === "graphql" ? "" : "/private-path",
        inputs: [{ key: "privateTenant", type: "string", required: true }, { key: "email", type: "string", required: true }],
        constants: { privateTenant: "private-tenant" }, fields: [{ key: "receipt", path: [], type: "string" }],
    })
    const read = operation()
    const operations = [write, { ...write, id: "privateHidden", ai: false }, { ...write, id: "privatePaused", enabled: false }]
    if (withRead) operations.push(read)
    const config = { ...source, operations, engine,
        schema: engine === "graphql" ? "type Query { ping: String } type Mutation { privateRoot(privateTenant:String!, email:String!): String }" : undefined }
    const { id, url, revisions } = await save(config)
    const reference = { id: "invite", datasourceId: id, operationId: write.id }
    const proposal = { version: 2, title: "邀请工作台", queries: [], components: [], apiActions: [reference] }
    const inspect = toolCall("list_api_actions", { sourceId: id })
    const create = (candidate: object) => toolCall("propose_workspace", { mode: "create", candidate })
    const sent: string[] = []
    const ask = async (steps: unknown[], current?: WorkspaceDocument, selected = false, hook?: (index: number) => Promise<void>) => {
        let index = 0
        const assistant = new WorkspaceAssistant(sources, () => ({
            async request(context, { tools }) {
                const parameters = tools.propose_workspace && asSchema(tools.propose_workspace.inputSchema).jsonSchema
                sent.push(JSON.stringify({ context, tools: Object.keys(tools), parameters }))
                await hook?.(index)
                return steps[index++]
            },
        }))
        const input = assistantInput({ instruction: "创建提交邀请的表单", datasourceIds: [id], current })
        const [draft] = await assistant.turn(selected ? { ...input, tableTarget: { sourceId: id, tableName: read.id } } : input, turnOptions)
        assert.ok(draft?.kind === "draft" && draft.document.version === 2)
        return draft.document
    }
    const saveDocument = (payload: object) => app.inject({ method: "POST", headers, url: "/api/workspaces", payload })
    return { id, revisions, reference, ask, proposal, inspect, create, sent, calls, saveDocument, revoke: async () => {
        write.ai = false
        const response = await app.inject({ method: "PUT", headers, url, payload: { source: config, revision: 1 } })
        assert.equal(response.statusCode, 200, response.body)
    } }
}

for (const engine of ["rest", "graphql"] as const) test(engine + " AI proposes a manual action without dispatch or private metadata", async t => {
    const { reference, ask, proposal, inspect, create, sent, calls, revisions, saveDocument } = await setup(t, engine)
    const draft = await ask([inspect, create(proposal), finishDraft("r2")])
    assert.deepEqual(draft.apiActions, [{ ...reference, revision: revisions.sendInvite }])
    assert.deepEqual(draft.components, [])
    const saved = await saveDocument(draft)
    assert.equal(saved.statusCode, 201, saved.body)
    assert.deepEqual(saved.json().document.apiActions, draft.apiActions)
    assert.match(sent[0]!, /list_api_actions/)
    assert.doesNotMatch(sent[0]!, /apiActions|sendInvite|propose_sql|query_dataset|describe_dataset/)
    assert.match(sent[1]!, /apiActions/)
    assert.match(sent[1]!, /提交邀请请求/)
    assert.doesNotMatch(sent.join(""), /127\.0\.0\.1|private|[0-9a-f]{64}/i)
    assert.deepEqual(calls, [])
})

test("API action proposals require observed references, no inline payload, live authorization and full source scope", async t => {
    const { ask, proposal, reference, inspect, create, sent, calls, revisions, revoke } = await setup(t, "rest", true)
    const invalid = { reason: "ai_invalid_workspace" }
    await assert.rejects(ask([create(proposal)]), invalid)
    await assert.rejects(ask([toolCall("list_api_actions", { search: "absent" }), create(proposal)]), invalid)
    for (const change of [{ operationId: "privateHidden" }, { operationId: "privatePaused" },
        { revision: revisions.sendInvite }, { inputs: { email: "test" } }, { automatic: true }]) {
        await assert.rejects(ask([inspect, create({ ...proposal, apiActions: [{ ...reference, ...change }] })]), invalid)
    }
    await assert.rejects(ask([inspect], undefined, true), { reason: "ai_invalid_tool_call" })
    assert.doesNotMatch(sent.at(-1)!, /list_api_actions/)
    await assert.rejects(ask([inspect, create(proposal)], undefined, false, async index => {
        if (index === 1) await revoke()
    }), { reason: "ai_source_scope_changed" })
    await assert.rejects(ask([inspect]), { reason: "ai_invalid_tool_call" })
    assert.doesNotMatch(sent.at(-1)!, /list_api_actions/)
    assert.deepEqual(calls, [])
})

test("mixed workspaces preserve API operation bindings on AI edits and replacement", async t => {
    const { id, ask, proposal, inspect, create, sent, calls } = await setup(t, "rest", true)
    const page = { version: 2, title: "目录", queries: [{ id: "q", datasourceId: id, table: "directory", fields: ["name"] }],
        components: [{ type: "table", title: "人员", id: "list", queryId: "q" }] }
    const read = toolCall("describe_dataset", { sourceId: id, tableName: "directory" })
    const draft = await ask([inspect, read, create({ ...page, apiActions: proposal.apiActions }), finishDraft("r3")])
    const view = toolCall("describe_workspace", {})
    const edit = await ask([view, toolCall("propose_workspace", { mode: "operations",
        candidate: { operations: [{ type: "component.rename", componentId: "list", title: "最新人员" }] } }), finishDraft("r2")], draft)
    assert.equal(edit.components[0]?.title, "最新人员")
    assert.deepEqual(edit.apiActions, draft.apiActions)
    const replace = (candidate: object) => toolCall("propose_workspace", { mode: "replace", candidate })
    const replaced = await ask([view, replace(page), finishDraft("r2")], edit)
    assert.deepEqual(replaced.apiActions, draft.apiActions)
    await assert.rejects(ask([view, replace({ ...page, apiActions: proposal.apiActions })], replaced), { reason: "ai_invalid_workspace" })
    assert.doesNotMatch(sent.slice(4).join(""), /sendInvite|list_api_actions|apiActions|[0-9a-f]{64}/)
    assert.deepEqual(calls, [])
})

test("metadata batches can discover API actions without executing them or accepting mixed writes", async t => {
    const { id, inspect, ask, create, proposal, calls } = await setup(t, "rest", true)
    const list = toolCall("list_datasets", { sourceId: id })
    const repeated = toolCall("list_api_actions", { sourceId: id, cursor: 0 })
    const batch = { kind: "metadata", calls: [list, inspect, repeated] }
    const draft = await ask([batch, create(proposal), finishDraft("r3")])
    assert.equal(draft.apiActions?.length, 1)
    for (const bad of [create(proposal), toolCall("list_api_actions", { cursor: -1 })]) {
        await assert.rejects(ask([{ ...batch, calls: [list, bad] }]), { reason: "ai_invalid_tool_call" })
    }
    assert.deepEqual(calls, [])
})

test("an action-only workspace can be renamed without discovering or changing its bindings", async t => {
    const { ask, proposal, inspect, create, sent, calls } = await setup(t, "rest")
    const draft = await ask([inspect, create(proposal), finishDraft("r2")])
    sent.length = 0
    const rename = toolCall("propose_workspace", { mode: "operations",
        candidate: { operations: [{ type: "workspace.rename", title: "新标题" }] } })
    const next = await ask([toolCall("describe_workspace", {}), rename, finishDraft("r2")], draft)
    assert.deepEqual(next, { ...draft, title: "新标题" })
    assert.doesNotMatch(sent.join(""), /list_api_actions|private-tenant|private-path/)
    assert.deepEqual(calls, [])
})
