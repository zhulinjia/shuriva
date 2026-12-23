import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { prepareSources } from "../../server/ai/generation-sources.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { assistantInput, toolCall, turnOptions } from "../fixtures/assistant-input.js"
import { ruleProposalInputSchema } from "../../shared/schemas/source-semantics.js"
import { checkDraft } from "../../server/ai/draft-validation.js"
import { redactFilters } from "../../server/ai/workspace-filter-values.js"
import { describeStatement } from "../../server/ai/tools/propose-sql.js"
import { WorkspaceTools } from "../../server/ai/workspace-tools.js"
import { createDatasourceModule } from "../../server/datasources/module.js"
import { validateWorkspaceBindings } from "../../server/workspaces/runtime-validation.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { buildMetricQuery } from "../../shared/business-metric.js"
import type { DatasourcePreferences } from "../../shared/schemas/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

const forbidden = /private-|forbidden-|local-only|fingerprint|ruleHistory|sampled|candidates|profile|distinctCount/
const signal = new AbortController().signal

async function setup(t: TestContext) {
    const { app, storage, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const path = createSqliteFile("local-only", ["private-row", "private-second"])
    function change(sql: string) {
        const db = new Database(path)
        try { db.exec(sql) } finally { db.close() }
    }
    change(`
        ALTER TABLE records ADD COLUMN tenant TEXT DEFAULT 'private-tenant';
        ALTER TABLE records ADD COLUMN amount INTEGER DEFAULT 500;
        ALTER TABLE records ADD COLUMN blocked TEXT;
        ALTER TABLE records ADD COLUMN ignored TEXT;
        CREATE TABLE internal (id INTEGER PRIMARY KEY);
    `)
    const sourceId = await createSource(cookie, "source", path)
    const target = { sourceId, tableName: "records" }
    const { sources } = createDatasourceModule(storage, new WorkspaceStore(storage))
    t.after(() => sources.close())
    const { tables } = await sources.describeCatalog(sourceId)
    function rule(label: string, field?: string, table = "records") {
        const fingerprint = tables.find(t => t.name === table)?.fingerprint
        assert.ok(fingerprint)
        return { id: randomUUID(), table, field, label, description: label + "说明", status: "confirmed" as const, fingerprint }
    }
    const term = { ...rule("处理环节", "status"), unit: "件", dictionary: [{ value: "done", label: "已办结" }] }
    let revision = 0
    async function save(settings: Partial<DatasourcePreferences>) {
        const result = await app.inject({
            method: "PUT", url: "/api/datasources/" + sourceId + "/metadata", headers,
            payload: { ...emptyDatasourcePreferences(), revision, ...settings },
        })
        assert.equal(result.statusCode, 200, result.body)
        assert.equal(result.json().revision, ++revision)
    }
    const prepare = () => prepareSources(sources, new Set([sourceId]), signal)
    async function tools() {
        const scope = await prepare()
        const sourceList = scope.toolSources()
        assert.doesNotMatch(JSON.stringify(sourceList), forbidden)
        return new WorkspaceTools({
            sources: sourceList, getDataset: (id, table) => scope.getDataset(id, table), signal,
            describeSql: (id, sql) => describeStatement(scope.bindings, id, sql),
        })
    }
    const post = (url: string, payload: object) => app.inject({ method: "POST", url, payload, headers })
    return { sources, sourceId, change, target, term, rule, save, tools, post, prepare }
}

test("business dictionaries inform the model without rewriting typed conditions or granting capabilities", async t => {
    const { sourceId, rule, save, prepare } = await setup(t)
    await save({ semantics: [
        { ...rule("金额", "amount"), aliases: ["总额"] },
        { ...rule("状态", "status"), aliases: ["closed"], unit: "status_unit", timeZone: "Asia/Shanghai",
            dictionary: [{ value: "C", label: "finished" }] },
    ] })
    const { bindings } = await prepare()
    function check(field: string, value: string | number, instruction: string, card = false) {
        const filters = [{ field, operator: "eq", value }]
        const doc = workspaceDocumentSchema.parse({
            version: 2, title: "检查", queries: [{ id: "q", datasourceId: sourceId, table: "records", fields: ["id"],
                filters: card ? [] : filters }],
            components: [{ type: "count", id: "c", title: "计数", queryId: "q", filters: card ? filters : [] }],
        })
        const result = checkDraft(doc, redactFilters(undefined), bindings, { instruction })
        assert.ok("document" in result, JSON.stringify(result))
        assert.deepEqual(result.document, doc)
    }
    for (const card of [true, false]) {
        for (const value of ["closed", "finished", "status_unit", "Shanghai", "C"]) check("status", value, "查看已关闭的订单", card)
        for (const term of ["金额", "总额"]) {
            check("amount", 0, term + "为零的订单", card)
            check("amount", 0, term + " = 0", card)
        }
    }
})

test("only confirmed terms become searchable, proposals come from the server's current projection", async t => {
    const { sources, sourceId, target, term, tools, save } = await setup(t)
    const meaning = { label: "处理时间", aliases: ["结案日"], timeZone: "Asia/Shanghai", description: "按照业务时区统计" }
    const input = { ...target, field: "status", ...meaning }
    for (const invalid of [{ aliases: [meaning.label] }, { aliases: ["A", "a"] }, { aliases: ["a\nb"] },
        { timeZone: "unknown" }, { field: undefined }, { sourceRevision: 1 }, { fingerprint: term.fingerprint }]) {
        assert.equal(ruleProposalInputSchema.safeParse({ ...input, ...invalid }).success, false)
    }
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            assert.doesNotMatch(JSON.stringify(context), forbidden)
            return toolCall("propose_business_rule", input)
        },
    }))
    const [block] = await assistant.turn(assistantInput({ instruction: "定义处理时间", datasourceIds: [sourceId] }), turnOptions)
    assert.ok(block?.kind === "text" && block.privateContext)
    assert.deepEqual(JSON.parse(JSON.stringify(block.ruleProposal)), { ...input, sourceName: "source",
        sourceRevision: 0, fingerprint: term.fingerprint })
    const search = async () => (await tools()).run("list_datasets", { search: "结案日" })
    assert.deepEqual((await search() as { data: { datasets: unknown[] } }).data.datasets, [])
    await save({ semantics: [{ ...term, ...meaning }] })
    assert.match(JSON.stringify(await search()), /"datasets":\[\{"sourceId"/)
    const rules = (await tools()).run("get_business_rules", target)
    assert.match(JSON.stringify(rules), /Asia\/Shanghai/)
    assert.doesNotMatch(JSON.stringify(rules), forbidden)
    await save({ access: { tables: [{ name: "records", columns: [{ name: "status", mask: "full" }] }] } })
    assert.equal((await tools()).run("propose_business_rule", input).ok, false)
})

test("tools find current field terms, return compact descriptions and disclose only confirmed business rules", async (t) => {
    const { sourceId, target, rule, term, save, tools, change, post } = await setup(t)
    const tableRule = rule("工单队列")
    const draft = { ...rule("forbidden-draft", "name"), status: "suggestion" as const }
    await save({
        access: { tables: [{ name: "records", profile: true, row: { field: "tenant", value: "private-tenant" } }] },
        semantics: [term, draft, tableRule],
    })
    const local = await post("/api/datasources/" + sourceId + "/profile", { table: "records", field: "status" })
    assert.equal(local.statusCode, 200, local.body)
    assert.match(local.body, /local-only/)
    const ai = await tools()
    const list = ai.run("list_datasets", { sourceId, search: term.label })
    assert.ok(list.ok)
    assert.deepEqual((list.data as { datasets: { tableName: string }[] }).datasets.map(t => t.tableName), ["records"])
    const detail = ai.run("describe_dataset", target)
    assert.ok(detail.ok)
    const description = (detail.data as { columns: { name: string; description?: string }[] }).columns.find(c => c.name === "status")?.description
    for (const note of [term.label, term.unit, "已办结"]) assert.ok(description?.includes(note), description)
    const field = ai.run("get_business_rules", { ...target, field: "status" })
    const table = ai.run("get_business_rules", target)
    assert.ok(field.ok && table.ok)
    assert.match(JSON.stringify(field.data), /处理环节说明/)
    assert.match(JSON.stringify(table.data), /工单队列/)
    const page = ai.run("get_business_rules", { ...target, cursor: 1 })
    assert.ok(page.ok)
    assert.match(JSON.stringify(page.data), /处理环节说明/)
    const proposal = ai.run("propose_business_rule", { ...target, field: "status", label: "另一建议", description: "只供确认" })
    assert.ok(proposal.ok)
    assert.deepEqual(proposal.data, { proposed: true, saved: false })
    const output = JSON.stringify([list, detail, field, table, page])
    assert.doesNotMatch(output, forbidden)
    for (const item of [draft, term, tableRule]) assert.ok(!output.includes(item.id) && !output.includes(item.fingerprint))
    change("ALTER TABLE records ADD COLUMN another TEXT")
    const next = await tools()
    assert.doesNotMatch(JSON.stringify([
        next.run("describe_dataset", target), next.run("get_business_rules", target),
        next.run("get_business_rules", { ...target, field: "status" }),
    ]), /处理环节|工单队列|已办结/)
})

test("metric discovery and AI candidate validation share the current scope and never project fixed conditions", async (t) => {
    const { sourceId, rule, tools, target, prepare, save, change } = await setup(t)
    const definition = { ...rule("结算余额", "amount"), metric: {
        fn: "sum" as const, filters: [{ field: "tenant", operator: "eq" as const, value: "private-tenant" }],
    } }
    const semantics = [definition]
    await save({ semantics })
    async function inspect() {
        const ai = await tools()
        const response = ["describe_dataset", "get_business_rules"].map(name =>
            ai.run(name, name === "get_business_rules" ? { ...target, field: "amount" } : target))
        for (const item of response) {
            assert.ok(item.ok)
            assert.doesNotMatch(JSON.stringify(item.data), forbidden)
        }
        return response.map(item => JSON.stringify(item))
    }
    for (const output of await inspect()) {
        assert.ok(output.includes(definition.id))
        assert.match(output, /结算余额/)
        assert.match(output, /"fn":"sum"/)
    }
    const query = buildMetricQuery(definition, sourceId, "balance")
    const document = workspaceDocumentSchema.parse({ ...documentFor(sourceId), queries: [query],
        components: [{ id: "card", title: "余额", type: "metric", field: "metricValue", queryId: query.id }] })
    const prepared = await prepare()
    validateWorkspaceBindings(document, prepared.bindings)
    const before = redactFilters(document)
    const check = (doc: unknown) => checkDraft(doc, before, prepared.bindings, { instruction: "修改标题" })
    assert.ok("document" in check({ ...document, title: "换标题" }))
    const dropped = { ...query, metricId: undefined }
    assert.ok("issues" in check({ ...document, queries: [dropped] }))
    assert.ok("issues" in check({ ...document, queries: [{ ...dropped, id: "other" }],
        components: [{ ...document.components[0], queryId: "other" }] }))
    const other = { ...query, metricId: randomUUID() }
    assert.throws(() => validateWorkspaceBindings({ ...document, queries: [other] }, prepared.bindings))
    await save({ semantics, aiScope: { mode: "selected", tables: [{ name: "records", columns: ["amount"] }] } })
    assert.throws(() => prepared.assertScopeCurrent())
    for (const output of await inspect()) assert.doesNotMatch(output, /结算余额|metricId/)
    const restricted = await prepare()
    assert.throws(() => validateWorkspaceBindings(document, restricted.bindings))
    await save({ semantics: [{ ...definition, description: "private-notes" }, rule("forbidden-note", "amount")],
        access: { tables: [{ name: "records", columns: [{ name: "amount", read: false, aggregate: true }] }] } })
    for (const output of await inspect()) assert.ok(output.includes(definition.id))
    await save({ semantics })
    change("ALTER TABLE records ADD COLUMN created TEXT")
    for (const output of await inspect()) assert.doesNotMatch(output, /结算余额|metricId/)
})

test("the tool directory and direct rule lookups both honor AI, read, masking and selection policies", async (t) => {
    const { target, rule, term, save, tools } = await setup(t)
    const excluded = ["name", "blocked", "ignored", "amount", "tenant"]
    await save({
        semantics: [term, ...excluded.map(field => rule("forbidden-" + field, field)), rule("forbidden-table", undefined, "internal")],
        tables: [{ name: "records", description: "", columns: excluded.map(name => ({ name, description: "forbidden-note-" + name })) }],
        aiScope: { mode: "selected", tables: [
            { name: "records", columns: ["id", "status", "name", "blocked", "amount", "tenant"] },
            { name: "internal", columns: ["id"] },
        ] },
        access: { tables: [
            { name: "internal", ai: false },
            { name: "records", columns: [
                { name: "name", mask: "partial" }, { name: "blocked", visible: false },
                { name: "amount", read: false, aggregate: true }, { name: "tenant", ai: false },
            ] },
        ] },
    })
    const ai = await tools()
    const all = ai.run("get_business_rules", target)
    assert.ok(all.ok)
    assert.match(JSON.stringify(all.data), /处理环节/)
    assert.doesNotMatch(JSON.stringify([all, ai.run("describe_dataset", target)]), forbidden)
    const search = ai.run("list_datasets", { sourceId: target.sourceId, search: "forbidden-" })
    assert.ok(search.ok)
    assert.deepEqual((search.data as { datasets: unknown[] }).datasets, [])
    const direct = await tools()
    for (const field of excluded) {
        const result = direct.run("get_business_rules", { ...target, field })
        if (result.ok) assert.deepEqual((result.data as { rules: unknown[] }).rules, [])
        else assert.equal(result.code, "scope_restricted")
        assert.doesNotMatch(JSON.stringify(result), forbidden)
    }
    assert.equal(direct.run("get_business_rules", { ...target, tableName: "internal" }).ok, false)
    assert.equal(direct.run("get_business_rules", { ...target, sourceId: randomUUID() }).ok, false)
})

test("a saved table receives default columns and sort restrictions without changing the document", async (t) => {
    const { sourceId, post, save } = await setup(t)
    const doc = workspaceDocumentSchema.parse(documentFor(sourceId))
    assert.equal(doc.version, 2)
    const saved = await post("/api/workspaces", doc)
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json<{ id: string; revision: number }>()
    await save({ access: { tables: [{ name: "records", columns: [
        { name: "name", defaultVisible: false, sort: false },
    ] }] } })
    const result = await post("/api/workspaces/" + id + "/query", { componentId: "table", revision })
    assert.equal(result.statusCode, 200, result.body)
    assert.deepEqual(result.json().defaultHidden, ["name"])
    assert.deepEqual(result.json().disabledFields, { filter: [], sort: ["name"] })
})

test("default hidden is a display preference and still returns authorized values to the workspace", async (t) => {
    const { sourceId, post, save } = await setup(t)
    await save({ access: { tables: [{ name: "records", columns: [{ name: "name", defaultVisible: false }] }] } })
    const doc = workspaceDocumentSchema.parse({ ...documentFor(sourceId), version: 2 })
    const saved = await post("/api/workspaces", doc)
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json<{ id: string; revision: number }>()
    const read = () => post("/api/workspaces/" + id + "/query", { componentId: "table", revision })
    const result = await read()
    assert.equal(result.statusCode, 200, result.body)
    assert.deepEqual(result.json().defaultHidden, ["name"])
    assert.match(result.body, /private-row/)
    await save({ access: { tables: [{ name: "records", columns: [{ name: "name", read: false }] }] } })
    const denied = await read()
    assert.ok([400, 403, 409].includes(denied.statusCode), denied.body)
    assert.doesNotMatch(denied.body, /private-row/)
})

test("AI rejects restricted SQL, writes and draft filters before any database operation", async (t) => {
    const { sourceId, save, prepare, tools } = await setup(t)
    const writes = [
        "UPDATE records SET amount=10 WHERE id=1", "UPDATE records SET name='test' WHERE id=1",
        "UPDATE records SET status='done' WHERE status='old'", "INSERT INTO records(status) VALUES ('new')",
        "DELETE FROM records WHERE id=1",
    ]
    const baseline = await tools()
    for (const sql of writes) assert.equal(baseline.run("propose_sql", { sourceId, sql }).ok, true, sql)
    await save({ access: { tables: [{
        name: "records", insert: false, delete: false, row: { field: "tenant", value: "private-tenant" },
        columns: [{ name: "status", filter: false }, { name: "amount", write: false }, { name: "name", mask: "full" }],
    }] } })
    const ai = await tools()
    const inspect = (sql: string) => ai.run("validate_query", { sourceId, sql })
    const propose = (sql: string) => ai.run("propose_sql", { sourceId, sql })
    assert.equal(inspect("SELECT id FROM records").ok, true)
    assert.equal(inspect("SELECT name FROM records").ok, false)
    assert.equal(propose("UPDATE records SET status='done' WHERE id=1").ok, true)
    for (const sql of writes) {
        const rejected = propose(sql)
        assert.ok(!rejected.ok && rejected.code !== "budget_exhausted", sql)
        assert.doesNotMatch(JSON.stringify(rejected), forbidden)
    }
    const { bindings } = await prepare()
    const validate = (options: object) => {
        const base = documentFor(sourceId)
        const document = workspaceDocumentSchema.parse({ ...base, version: 2, queries: [{ ...base.queries[0], fields: ["id"], ...options }] })
        validateWorkspaceBindings(document, bindings)
    }
    validate({})
    validate({ sql: "SELECT id FROM records" })
    assert.throws(() => validate({ filters: [{ field: "status", operator: "eq", value: "test" }] }))
    assert.throws(() => validate({ sql: "SELECT id FROM records WHERE status='test'" }))
})
