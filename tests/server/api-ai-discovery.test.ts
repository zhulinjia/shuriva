import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { asSchema } from "ai"
import { BindingEvidence } from "../../server/ai/binding-evidence.js"
import { bindReadInputs, compileReadInput } from "../../server/ai/proposal-queries.js"
import { prepareSources } from "../../server/ai/generation-sources.js"
import type { Proposal } from "../../server/ai/schemas/workspace-tool-input.js"
import { WorkspaceTools } from "../../server/ai/workspace-tools.js"
import { importGraphql } from "../../server/datasources/api/graphql.js"
import { createDatasourceModule } from "../../server/datasources/module.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { apiFixture, operation } from "../fixtures/api-origin.js"

const privateData = /private|unlistedField|unlisted|127\.0\.0\.1|credential|revision|[0-9a-f]{64}|graphqlField/i

async function setup(t: TestContext) {
    const { calls, storage, source, save } = await apiFixture(t, () => ({ items: [{ name: "private-row" }] }))
    const { sources } = createDatasourceModule(storage, new WorkspaceStore(storage))
    t.after(() => sources.close())
    const { id } = await save({ ...source, operations: [
        operation({
            description: "会员联系册", path: "/private-path",
            constants: { privateCommand: "private-value" },
            fields: [
                { key: "name", type: "string", path: ["privateName"], label: "联系人姓名" },
                { key: "nickname", type: "string", path: ["nickname"] },
                { key: "unlistedField", type: "string", path: ["unlistedField"], ai: false },
                { key: "privateField", type: "string", path: ["secret"], ai: false, label: "不对外字段" },
            ],
            inputs: [{ key: "privateCommand", type: "string" },
                { key: "term", label: "搜索关键字", type: "string", choices: ["private-choice"], required: true },
                { key: "size", type: "integer" }, { key: "offset", type: "integer" },
                { key: "by", type: "string" }, { key: "direction", type: "string" }],
            page: { size: "size", position: "offset", kind: "offset", total: ["privateTotal"] },
            order: { field: "by", direction: "direction", allowed: ["name", "privateField"] },
            identity: "privateField",
        }),
        operation({ id: "unlisted", ai: false }),
        operation({ id: "privatePaused", enabled: false }),
        operation({ id: "privateWrite", method: "POST", kind: "write" }),
    ] })
    const { schema, operations } = importGraphql(`
        type Query { graphqlField: [Item!]! }
        type Item { name: String, privateName: String }
    `)
    const op = operations[0]!
    const graph = await save({ ...source, engine: "graphql", schema, endpoint: "https://private.example.invalid/graphql",
        auth: { kind: "bearer", secret: "private-credential" },
        operations: [{ ...op, id: "members", name: "会员", enabled: true, ai: true,
            fields: op.fields.map(f => ({ ...f, ai: f.key === "name" })) }] })
    const signal = new AbortController().signal
    const scope = await prepareSources(sources, new Set([id, graph.id]), signal)
    const proposals: Proposal[] = []
    function tools() {
        const evidence = new BindingEvidence()
        return new WorkspaceTools({
            signal, sources: scope.toolSources(), getDataset: scope.getDataset.bind(scope),
            recordPage: evidence.recordPage.bind(evidence),
            propose(proposal) {
                const { issues } = bindReadInputs(proposal, evidence.project(scope.bindings))
                if (!issues.length) proposals.push(proposal)
                return issues
            },
        })
    }
    return { calls, proposals, tools, bindings: scope.bindings, rest: { sourceId: id, tableName: "directory" },
        graph: { sourceId: graph.id, tableName: "members" } }
}

test("API discovery returns only authorized operation names, labels and public input capabilities", async t => {
    const { calls, tools, rest, graph } = await setup(t)
    const session = tools()
    const list = session.run("list_datasets", {})
    assert.ok(list.ok)
    assert.match(JSON.stringify(list.data), /"kind":"rest".*"kind":"graphql"/)
    const match = session.run("list_datasets", { search: "联系人姓名" })
    assert.ok(match.ok)
    assert.match(JSON.stringify(match.data), /directory/)
    const results = [list, match, session.run("describe_dataset", graph)]
    const detail = session.run("describe_dataset", rest)
    assert.ok(detail.ok)
    const json = JSON.stringify(detail.data)
    for (const label of ["会员联系册", "联系人姓名", "搜索关键字"]) assert.ok(json.includes(label))
    assert.match(json, /"pagination":"offset"/)
    assert.match(json, /"sort":\["name"\]/)
    assert.match(json, /"required":true/)
    assert.match(json, /"controlOperators":\["contains","eq"\]/)
    assert.match(json, /"dialect":"sqlite"/)
    const capabilities = session.run("list_workspace_capabilities", { category: "query" })
    assert.ok(capabilities.ok)
    assert.match(JSON.stringify(capabilities.data), /"features":\[[^\]]*"period"/)
    assert.match(JSON.stringify(capabilities.data), /"timeAxisUnits":\[[^\]]*"month"/)
    results.push(detail, capabilities)
    for (const tableName of ["unlisted", "privateWrite", "privatePaused"]) {
        const denied = session.run("describe_dataset", { ...rest, tableName })
        assert.equal(denied.ok, false)
        results.push(denied)
    }
    assert.doesNotMatch(JSON.stringify(results), privateData)
    assert.doesNotMatch(JSON.stringify(results), /不对外字段|grouped_aggregates|fixed_filters/)
    assert.deepEqual(calls, [])
})

test("a visible API SQL alias gives no evidence for a same-named input column", async t => {
    const { calls, rest, bindings } = await setup(t)
    const input = { id: "q", datasourceId: rest.sourceId, sql: "SELECT name AS nickname FROM directory" }
    const query = compileReadInput(input, bindings, [])
    assert.ok(!("diagnostic" in query))
    const document = workspaceDocumentSchema.parse({
        version: 3, title: "联系人", queries: [query], components: [{ type: "table", id: "list", title: "列表", queryId: "q" }],
    })
    const evidence = new BindingEvidence()
    evidence.recordDefinition(query, bindings)
    const known = evidence.project(bindings, document)
    assert.ok(!("diagnostic" in compileReadInput(input, known, [])))
    assert.ok("diagnostic" in compileReadInput({ ...input, sql: "SELECT nickname FROM directory" }, known, []))
    assert.deepEqual(calls, [])
})

test("API field inspection exposes approved declarations only and never requests response data", async t => {
    const { calls, tools, rest, graph } = await setup(t)
    for (const target of [rest, graph]) {
        const session = tools()
        const detail = session.run("describe_dataset", { ...target, field: "name" })
        assert.ok(detail.ok)
        const json = JSON.stringify(detail.data)
        assert.match(json, /"inspection":\{"mode":"schema","valuesReturned":false,"blockedReason":"接口仅授权结构发现/)
        assert.match(json, /"name":"name","type":"TEXT"/)
        assert.match(json, /"nullable":(false|true)/)
        assert.doesNotMatch(json, /targetRef|sampleRef|allowExtended/)
        assert.doesNotMatch(json, privateData)
        const hidden = session.run("describe_dataset", { ...target, field: "unlistedField" })
        assert.ok(hidden.ok)
        assert.match(JSON.stringify(hidden.data), /"columns":\[\]/)
        assert.doesNotMatch(JSON.stringify(hidden.data), privateData)
    }
    assert.deepEqual(calls, [])
})

test("interface proposals use authorized workspace SQL with no credentials, revision or standalone execution", async t => {
    const { calls, proposals, tools, rest, graph } = await setup(t)
    for (const target of [rest, graph]) {
        const session = tools()
        const rows = { ...target, mode: "rows", fields: ["name"] }
        const query = { id: "q", datasourceId: target.sourceId, sql: "SELECT name FROM " + target.tableName }
        const submit = (value: object) => session.run("propose_workspace", { create: {
            title: "记录", queries: [value], components: [{ type: "table", id: "list", title: "列表", queryId: "q" }],
        } })
        assert.equal(session.run("query_dataset", rows).ok, false)
        assert.equal(submit(query).ok, false)
        assert.ok(session.run("describe_dataset", target).ok)
        const proposal = session.forStep().propose_workspace!
        assert.doesNotMatch(JSON.stringify(asSchema(proposal.inputSchema).jsonSchema), /"api":|"revision":/)
        const sql = session.run("list_workspace_capabilities", { category: "sql", sourceId: target.sourceId })
        assert.ok(sql.ok)
        assert.partialDeepStrictEqual(sql.data, { capabilities: { sql: { dialect: "sqlite", singleOperation: true, joins: [] } } })
        assert.doesNotMatch(JSON.stringify(sql.data), /INSERT|DELETE|UPDATE|proposalsOnly/)
        assert.ok(submit(query).ok)
        assert.equal(submit({ id: query.id, datasourceId: query.datasourceId, table: target.tableName, fields: ["name"] }).ok, false)
        for (const change of [
            { fields: ["privateField"] }, { distinct: true }, { includeCount: true },
            { filters: [{ field: "name", operator: "eq", value: "secret" }] },
            { orderBy: { field: "name", direction: "asc" } },
            { api: { revision: "a".repeat(64) } }, { sql: query.sql + " WHERE privateField IS NOT NULL" },
            { sql: "DELETE FROM " + target.tableName }, { sql: query.sql + " UNION ALL SELECT name FROM unlisted" },
        ]) {
            assert.equal(submit({ ...query, ...change }).ok, false)
        }
    }
    assert.equal(proposals.length, 2)
    assert.doesNotMatch(JSON.stringify(proposals), privateData)
    assert.deepEqual(calls, [])
})
