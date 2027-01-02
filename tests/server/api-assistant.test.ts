import assert from "node:assert/strict"
import test from "node:test"
import { seedModelService } from "../fixtures/model-service.js"
import { assistantResponseSchema } from "../../shared/schemas/assistant-turn.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { apiFixture, operation } from "../fixtures/api-origin.js"
import { TransformTickets } from "../../server/ai/transform-tickets.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { enableTransformProposals } from "../fixtures/transform-ai.js"
import { assistantInput, toolCall, finishDraft, turnOptions, type MockContext, proposalDocument } from "../fixtures/assistant-input.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"
import { planningCapabilities } from "../../shared/schemas/workspace-blocks/capabilities.js"
import { createDatasourceModule } from "../../server/datasources/module.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { validateWorkspaceForSave } from "../../server/workspaces/runtime.js"
import { ReadActionCatalog } from "../../server/actions/read-catalog.js"
import { onNextSqliteProcess } from "./fixtures/sqlite-process.js"
import { prepareSources } from "../../server/ai/generation-sources.js"
import { bindReadInputs, compileReadInput } from "../../server/ai/proposal-queries.js"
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
        const describe = () => toolCall("describe_dataset", target)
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
        steps.push(describe(), { kind: "finish", blocks: [{ kind: "evidence", ref: "r1" }] })
        const evidence = await ask(task.instruction)
        assert.ok(evidence?.kind === "evidence" && evidence.isApi)
        assert.ok(!evidence.columns.includes("主键顺序"))
        const expected = { fields: ["name"] }
        const dataset = { id: "q", datasourceId: id, sql: "SELECT name FROM directory" }
        steps.push(describe(), toolCall("propose_workspace", { create: { title: "目录", queries: [dataset],
                components: [{ type: "table", id: "list", title: "目录", queryId: "q" }] } }), finishDraft("r2"))
        const list = await ask("给我看看目录里的名称")
        assert.ok(list?.kind === "draft")
        assert.deepEqual(list.document.queries[0]?.fields, expected.fields)
        const binding = { revision: revisions.directory }
        assert.deepEqual(list.document.queries[0]?.api, binding)
        const componentId = list.document.components[0]!.id
        steps.push(toolCall("propose_workspace", { operations: [{ type: "component.update", componentId, changes: { title: "当前目录" } }] }))
        const planningIndex = sent.length
        const edited = await ask("把表格改名为当前目录", list.document)
        assert.match(sent[planningIndex]!, /boundColumns.*公开字段标签/)
        assert.ok(edited?.kind === "draft", edited?.kind)
        assert.equal(edited.document.components[0]?.title, "当前目录")
        assert.deepEqual(edited.document.queries, list.document.queries)
        steps.push(toolCall("propose_workspace", { operations: [{ type: "component.update", componentId, changes: { title: "授权目录" } }] }))
        const scoped = await ask("调整当前块的标题", edited.document, componentId)
        assert.ok(scoped?.kind === "draft")
        assert.equal(scoped.document.components[0]?.title, "授权目录")
        assert.deepEqual(scoped.document.queries, list.document.queries)
        assert.ok(edited.document.version === 3)
        const available = planningCapabilities(edited.document.components, edited.document)[componentId]!
        for (const op of ["form", "addRowDetail", "subview", "displayRule"]) {
            assert.ok(!available.includes(op))
        }
        for (const op of ["controls", "pageFilters", "period"]) assert.ok(available.includes(op), op)
        const { sources } = createDatasourceModule(storage, new WorkspaceStore(storage))
        t.after(() => sources.close())
        const offline = {
            getPublic: sources.getPublic.bind(sources), describe: sources.describe.bind(sources),
            execute: async () => assert.fail("preflight must not execute a query"),
        }
        let preflight = false
        t.after(onNextSqliteProcess("snapshot", () => { preflight = true }))
        await validateWorkspaceForSave(offline, list.document, new ReadActionCatalog())
        assert.ok(preflight, "an API read is preflighted even without a database prepareRead callback")
        const blocked = { ...list.document, queries: list.document.queries.map(q => ({
            ...q, sql: "SELECT forbiddenColumn AS name FROM directory",
        })) }
        await assert.rejects(validateWorkspaceForSave(offline, blocked, new ReadActionCatalog()))
        assert.equal(calls.length, 0)
        const scope = await prepareSources(sources, new Set([id]), new AbortController().signal)
        enableTransformProposals(t)
        const tickets = new TransformTickets()
        t.after(() => tickets.dispose())
        const instruction = "把名称转大写"
        const planner = new WorkspaceAssistant(sources, () => ({
            async request(raw) {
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
        assert.partialDeepStrictEqual(insert(dataset).proposal.candidate.operations, [{ type: "query.add",
            query: { ...dataset, operation: queryOperation, table: "directory", fields: ["name"], limit: 50, api: binding } }])
        assert.ok(insert({ ...dataset, api: binding }).issues.length)
        assert.ok(insert({ id: "q", datasourceId: id, table: "directory", fields: ["name"] }).issues.length)
        assert.ok(insert({ ...dataset, sql: "SELECT name FROM directory WHERE forbiddenColumn IS NOT NULL" }).issues.length)
        const candidate = { version: 3, title: "目录详情", queries: [dataset],
            components: [{ type: "detail", title: "目录资料", id: "item", queryId: "q" }] }
        steps.push(describe(), toolCall("list_workspace_capabilities", { category: "component" }),
            toolCall("propose_workspace", { create: proposalDocument(candidate) }), finishDraft("r3"))
        const detail = await ask("以详情形式展示目录名称")
        assert.ok(detail?.kind === "draft")
        assert.equal(detail.document.components[0]?.type, "detail")
        assert.deepEqual(detail.document.queries[0]?.fields, expected.fields)
        assert.deepEqual(detail.document.queries[0]?.api, binding)
        const aggregate = { ...candidate,
            queries: [{ ...dataset, sql: "SELECT COUNT(name) AS names FROM directory" }],
            components: [{ type: "metric", title: "目录数量", id: "names", queryId: "q", field: "names" }] }
        steps.push(describe(), toolCall("propose_workspace", { create: proposalDocument(aggregate) }), finishDraft("r2"))
        const metric = await ask("统计目录姓名数量")
        assert.ok(metric?.kind === "draft")
        assert.deepEqual(metric.document.queries[0]?.fields, ["names"])
        assert.deepEqual(metric.document.queries[0]?.api, binding)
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
        steps.splice(0, steps.length, describe(), { kind: "finish", blocks: [{ kind: "evidence", ref: "r1" }] })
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

    test(engine + " assistant creates and edits periods and time comparisons without requesting API data", async t => {
        const { calls, source, storage, save } = await apiFixture(t, () => undefined)
        const op = operation({ fields: [
            { key: "amount", type: "integer", path: ["amount"] },
            { key: "placed", type: "string", format: "datetime", path: ["placed"] },
            { key: "privateDate", type: "string", format: "date", path: ["privateDate"], ai: false },
        ] })
        if (engine === "graphql") {
            Object.assign(op, { root: "directory", method: "POST", path: "", result: [] })
            source.schema = "type Item { amount: Int placed: String privateDate: String } type Query { directory: [Item] }"
        }
        const { id } = await save({ ...source, engine, operations: [op] })
        const { sources } = createDatasourceModule(storage, new WorkspaceStore(storage))
        t.after(() => sources.close())
        const period = { field: "placed", range: { type: "rolling", unit: "day", count: 7 } }
        const next = { field: "placed", range: { type: "calendar", unit: "month" } }
        const candidate = { version: 3, title: "销售", queries: [
            { id: "q", datasourceId: id, sql: "SELECT SUM(amount) AS total FROM directory" },
            { id: "daily", datasourceId: id, sql: "SELECT DATE(placed) AS bucket, SUM(amount) AS total FROM directory GROUP BY bucket ORDER BY bucket",
                timeAxis: { field: "placed", as: "bucket" } },
        ], components: [
            { id: "sales", type: "metric", queryId: "q", field: "total", title: "销售额", period },
            { id: "trend", type: "chart", queryId: "daily", chartType: "line", xField: "bucket", yField: "total", title: "趋势",
                time: { range: period.range }, analysis: { comparison: "previous" } },
        ] }
        const assistant = new WorkspaceAssistant(sources, () => ({
            async request(raw) {
                const { results, current } = raw as MockContext & { current: boolean }
                assert.doesNotMatch(JSON.stringify(raw), /privateDate/)
                if (!results.length) return toolCall("describe_dataset", { sourceId: id, tableName: "directory" })
                if (results.at(-1)?.tool === "propose_workspace") return finishDraft(results.at(-1)!.ref)
                assert.match(JSON.stringify(results), /DATETIME/)
                if (!current) return toolCall("propose_workspace", { create: proposalDocument(candidate) })
                return toolCall("propose_workspace", { operations: [
                    { type: "component.update", componentId: "sales", changes: { period: next } },
                    { type: "component.update", componentId: "trend", changes: { time: { range: next.range, unit: "week" },
                        analysis: { comparison: "year" } } },
                ] })
            },
        }))
        const [draft] = await assistant.turn(assistantInput({ instruction: "显示近七天销售额和趋势，与上期对比", datasourceIds: [id] }), turnOptions)
        assert.ok(draft?.kind === "draft", JSON.stringify(draft))
        const first = draft.document.components[0]
        assert.deepEqual(first?.type === "metric" && first.period, period)
        const chart = draft.document.components[1]
        assert.equal(chart?.type === "chart" && chart.analysis?.comparison, "previous")
        const [edited] = await assistant.turn(assistantInput({
            instruction: "都改为本月，趋势按周显示，与上年同期对比", datasourceIds: [id], current: draft.document,
        }), turnOptions)
        assert.ok(edited?.kind === "draft", JSON.stringify(edited))
        const updated = edited.document.components[0]
        assert.deepEqual(updated?.type === "metric" && updated.period, next)
        const trend = edited.document.components[1]
        assert.deepEqual(trend?.type === "chart" && trend.time, { range: next.range, unit: "week" })
        assert.equal(trend?.type === "chart" && trend.analysis?.comparison, "year")
        assert.deepEqual(edited.document.queries[1]?.timeAxis, { field: "placed", as: "bucket" })
        assert.deepEqual(edited.document.queries, draft.document.queries)
        assert.deepEqual(calls, [])
    })

    test(engine + " assistant creates private chart and card tables from the authorized operation without running it", async t => {
        const { calls, source, storage, save } = await apiFixture(t, () => undefined)
        const query = operation({ fields: [
            { key: "name", type: "string", path: ["name"] },
            { key: "amount", type: "integer", path: ["amount"] },
            { key: "hidden", type: "string", path: ["hidden"], ai: false },
        ] })
        if (engine === "graphql") {
            Object.assign(query, { root: "directory", method: "POST", path: "", result: [] })
            source.schema = "type Item { name: String amount: Int hidden: String } type Query { directory: [Item] }"
        }
        const { id, revisions } = await save({ ...source, engine, operations: [query] })
        const { sources } = createDatasourceModule(storage, new WorkspaceStore(storage))
        t.after(() => sources.close())
        const scope = await prepareSources(sources, new Set([id]), new AbortController().signal)
        const read = (key: string, sql: string) => compileReadInput({ id: key, datasourceId: id, sql }, scope.bindings, [])
        const current = workspaceDocumentSchema.parse({
            version: 3, title: "目录", queries: [
                read("groups", "SELECT name, SUM(amount) AS total FROM directory GROUP BY name"),
                read("total", "SELECT SUM(amount) AS total FROM directory WHERE amount > 1"),
                read("list", "SELECT name, amount FROM directory"),
            ], components: [
                { type: "chart", id: "chart", title: "分组", queryId: "groups", chartType: "bar", xField: "name", yField: "total" },
                { type: "metric", id: "metric", title: "总额", queryId: "total", field: "total" },
                { type: "count", id: "count", title: "笔数", queryId: "list", filters: [{ field: "amount", operator: "gt", value: 1 }] },
            ],
        })
        for (const { id: targetId } of current.components) {
            const assistant = new WorkspaceAssistant(sources, () => ({
                async request(context) {
                    const { capabilities } = context as { capabilities: Record<string, string[]> }
                    assert.ok(capabilities[targetId]?.includes("changes.drilldown"))
                    assert.ok(!JSON.stringify(context).includes(revisions.directory!))
                    return toolCall("propose_workspace", { operations: [{ type: "component.update", componentId: targetId, changes: { drilldown: { fields: "all" } } }] })
                },
            }))
            const input = assistantInput({ current, instruction: "加明细表显示全部可见字段", datasourceIds: [id] })
            const [draft] = await assistant.turn(input, turnOptions)
            assert.ok(draft?.kind === "draft", JSON.stringify(draft))
            const { document } = draft
            const table = document.components.find(c => c.type === "table")
            assert.ok(table?.subview && table.subview.ownerId === targetId)
            assert.equal(table.subview.event, targetId === "chart" ? "point" : "inspect")
            const detail = document.queries.find(q => q.id === table.queryId)!
            assert.deepEqual(detail.api, { revision: revisions.directory })
            assert.deepEqual(detail.fields, ["name", "amount"])
            assert.equal(detail.identity, undefined)
            assert.equal(table.form, undefined)
        }
        assert.deepEqual(calls, [])
    })
}
