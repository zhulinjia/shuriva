import assert from "node:assert/strict"
import test from "node:test"
import { seedModelService } from "../fixtures/model-service.js"
import { assistantResponseSchema } from "../../shared/schemas/assistant-turn.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { apiFixture, operation } from "../fixtures/api-origin.js"
import { TransformTickets } from "../../server/ai/transform-tickets.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { enableTransformProposals } from "../fixtures/transform-ai.js"
import { assistantInput, toolCall, finishDraft, turnOptions } from "../fixtures/assistant-input.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"
import { planningCapabilities } from "../../shared/schemas/workspace-blocks/capabilities.js"
import { createDatasourceModule } from "../../server/datasources/module.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { prepareSources } from "../../server/ai/generation-sources.js"
import { bindReadInputs } from "../../server/ai/proposal-queries.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"

for (const engine of ["rest", "graphql"] as const) {
    test(engine + " assistant can discover, bind and edit a saved operation without seeing private state", async t => {
        const { app, headers, calls, source, storage, save } = await apiFixture(t, () => engine === "graphql" ?
            { data: { lookup: [{ name: "private-record" }] } } : { items: [{ name: "private-record" }] })
        const query = operation({ path: "/hidden-path", description: "公开业务标签",
            fields: [{ key: "name", label: "公开字段标签", type: "string", path: ["name"] },
                { key: "forbiddenColumn", type: "string", path: ["forbiddenColumn"], ai: false }],
            inputs: [{ key: "tenant", type: "string", required: true }], constants: { tenant: "private-tenant" } })
        if (engine === "graphql") {
            query.root = "lookup"
            query.method = "POST"
            query.path = ""
            query.result = []
            source.schema = "type Item { name: String forbiddenColumn: String } type Query { lookup(tenant:String!): [Item] }"
        }
        const { id, revisions } = await save({ ...source, engine, operations: [query] })
        const task = { datasourceIds: [id], instruction: "查一下目录结构" }
        seedModelService(storage, { provider: "custom", baseUrl: "https://example.test", apiKey: "fixture", model: "test-model" })
        const target = { sourceId: id, tableName: query.id }
        const describe = (goal: "create" | "answer", requirement: string) =>
            toolCall("describe_dataset", { ...target, delivery: { goal, requirements: [{ requirement }] } })
        const sent: string[] = []
        const steps: unknown[] = []
        t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
            sent.push(String(init.body))
            return Response.json(chatToolReply(steps.shift(), "assistant_step"))
        })
        const post = (path: string, payload: object) => app.inject({ method: "POST", url: "/api/" + path, headers, payload })
        async function ask(instruction: string, current?: WorkspaceDocument, targetComponentId?: string) {
            const response = await post("assistant/turns", assistantInput({ ...task, instruction, current, targetComponentId }))
            assert.equal(response.statusCode, 200, response.body)
            return assistantResponseSchema.parse(response.json()).blocks[0]
        }
        steps.push(describe("answer", task.instruction), { kind: "finish", blocks: [{ kind: "evidence", ref: "r1" }] })
        const evidence = await ask(task.instruction)
        assert.ok(evidence?.kind === "evidence" && evidence.isApi)
        assert.ok(!evidence.columns.includes("主键顺序"))
        const expected = { fields: ["name"] }
        steps.push(describe("create", "给我看看目录里的名称"), toolCall("query_dataset", { ...target, mode: "rows", fields: ["name"] }))
        const list = await ask("给我看看目录里的名称")
        assert.ok(list?.kind === "draft")
        assert.deepEqual(list.document.queries[0]?.fields, expected.fields)
        const binding = { revision: revisions.directory }
        assert.deepEqual(list.document.queries[0]?.api, binding)
        const componentId = list.document.components[0]!.id
        steps.push(toolCall("plan_workspace", { delivery: { goal: "edit", requirements: [{ requirement: "把表格改名为当前目录" }] },
            actions: [{ kind: "rename", targetId: componentId, title: "当前目录" }] }))
        const edited = await ask("把表格改名为当前目录", list.document)
        assert.ok(edited?.kind === "draft", edited?.kind)
        assert.equal(edited.document.components[0]?.title, "当前目录")
        assert.deepEqual(edited.document.queries, list.document.queries)
        steps.push(toolCall("plan_workspace", { delivery: { goal: "edit", requirements: [{ requirement: "调整当前块的标题" }] },
            actions: [{ kind: "rename", targetId: componentId, title: "授权目录" }] }))
        const scoped = await ask("调整当前块的标题", edited.document, componentId)
        assert.ok(scoped?.kind === "draft")
        assert.equal(scoped.document.components[0]?.title, "授权目录")
        assert.deepEqual(scoped.document.queries, list.document.queries)
        assert.ok(edited.document.version === 2)
        const available = planningCapabilities(edited.document.components, edited.document)[componentId]!
        for (const op of ["form", "addRowDetail", "subview", "controls", "pageFilters", "displayRule"]) {
            assert.ok(!available.includes(op))
        }
        const dataset = { id: "q", datasourceId: id, table: "directory", fields: ["name"] }
        const { sources } = createDatasourceModule(storage, new WorkspaceStore(storage))
        t.after(() => sources.close())
        const scope = await prepareSources(sources, new Set([id]), new AbortController().signal)
        enableTransformProposals(t)
        const tickets = new TransformTickets()
        t.after(() => tickets.dispose())
        const instruction = "把名称转大写"
        const planner = new WorkspaceAssistant(sources, () => ({
            async request() { return assert.fail("unexpected API operation") },
            async planEdit(raw) {
                assert.doesNotMatch(JSON.stringify(raw), /private-|hidden-path|forbiddenColumn/)
                const context = raw as { purpose: string; transformTargets?: { fields: { ref: string; name: string }[] }[] }
                if (context.purpose === "write_transform")
                    return toolCall("write_transform", { source: "function transform(input) { return String(input).toUpperCase() }" })
                const fields = context.transformTargets?.[0]?.fields
                assert.deepEqual(fields?.map(field => field.name), ["name"])
                return toolCall("plan_transform", { targetRef: fields![0]!.ref, scope: "value", output: "text", requirement: instruction })
            },
        }), { transformTickets: tickets })
        const beforeProposal = calls.length
        const fields: string[] = []
        await planner.turn(assistantInput({ ...task, instruction, current: list.document }), {
            ...turnOptions, transformProtocol: true, onProposal(p) { fields.push(p.candidate.spec.target) },
        })
        assert.deepEqual(fields, ["name"])
        assert.equal(calls.length, beforeProposal)
        const insert = (value: unknown) => bindReadInputs({ mode: "operations",
            candidate: { operations: [{ type: "query.add", query: value }] } }, scope.bindings)
        assert.deepEqual(insert(dataset).proposal.candidate.operations, [{ type: "query.add", query: { ...dataset, operation: queryOperation, limit: 50, api: binding } }])
        assert.ok(insert({ ...dataset, api: binding }).issues.length)
        const candidate = { version: 2, title: "目录详情", queries: [dataset],
            components: [{ type: "detail", title: "目录资料", id: "item", queryId: "q" }] }
        steps.push(describe("create", "以详情形式展示目录名称"), toolCall("list_workspace_capabilities", { category: "component" }),
            toolCall("propose_workspace", { mode: "create", candidate }), finishDraft("r3"))
        const detail = await ask("以详情形式展示目录名称")
        assert.ok(detail?.kind === "draft")
        assert.equal(detail.document.components[0]?.type, "detail")
        assert.deepEqual(detail.document.queries[0]?.fields, expected.fields)
        assert.deepEqual(detail.document.queries[0]?.api, binding)
        const saved = await post("workspaces", edited.document)
        assert.equal(saved.statusCode, 201, saved.body)
        const { id: workspace, revision } = saved.json()
        assert.deepEqual(calls, [])
        const page = await post("workspaces/api/read", { componentId, automatic: false, params: { inputs: {} },
            scope: { kind: "saved", id: workspace, revision } })
        assert.equal(page.statusCode, 200, page.body)
        assert.match(page.body, /private-record/)
        assert.equal(calls.length, 1)
        const followup = "查看刚刚读过的接口字段结构"
        const before = sent.length
        steps.splice(0, steps.length, describe("answer", followup), { kind: "finish", blocks: [{ kind: "evidence", ref: "r1" }] })
        const rechecked = await ask(followup, edited.document)
        assert.ok(rechecked?.kind === "evidence" && rechecked.isApi, JSON.stringify(rechecked))
        assert.match(sent.slice(before).join(""), /接口仅授权结构发现/)
        assert.equal(calls.length, 1, "assistant must not re-run the user's API read")
        const transmitted = sent.join("")
        assert.match(transmitted, /公开业务标签/)
        assert.match(transmitted, /公开字段标签/)
        for (const hidden of [source.endpoint, "hidden-path", "private-record", "private-tenant", "forbiddenColumn",
            "type Item", revisions.directory!]) assert.ok(!transmitted.includes(hidden), "sensitive metadata leaked")
    })
}
