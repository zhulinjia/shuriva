import { assertClarification, assertDraft, scriptedTurn, assistantInput, scriptedDraft, toolCall, turnOptions } from "../fixtures/assistant-input.js"
import { strict as assert } from "node:assert"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import Database from "better-sqlite3"
import { compileQuery } from "../../server/datasources/query.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import type { DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { TurnResults } from "../../server/ai/turn-results.js"
import { providerInput } from "../fixtures/model-service.js"
import { publicProviders, updateProvider } from "../../server/ai/settings-policy.js"
import type { Configuration } from "../../server/ai/schemas/configuration.js"
import { describeDataset } from "../../server/ai/tools/describe-dataset.js"
import { ServiceError } from "../../server/errors.js"
import { storedWorkspaceDocumentSchema } from "../../shared/schemas/workspace-response.js"

const id = randomUUID()
const other = randomUUID()
const schema: DatasourceSchema = {
    tables: [{ name: "shops", kind: "table", columns: [{ name: "store", type: "TEXT" }] }],
    warnings: [],
    preferences: emptyDatasourcePreferences(),
}
const query = { id: "q", datasourceId: id, table: "shops", fields: ["store"], filters: [{ field: "store", value: "A", operator: "eq" }] }
const card = { type: "count", id: "first", title: "门店", queryId: "q" }
const doc = workspaceDocumentSchema.parse({ version: 2, title: "门店", queries: [query], components: [card] })
const source = { getPublic: (id: string) => ({ id, engine: "sqlite" as const, name: "样例" }),
    describe: async () => schema, isScopeCurrent: () => true }

test("new previews use the sole checked document without delivering invalid citations or changing saved edits", () => {
    const results = new TurnResults()
    const draft = { kind: "draft" as const, mode: "create" as const, document: doc }
    const edit = { ...draft, mode: "edit" as const }
    results.add({ observation: { ref: "r1", tool: "propose_workspace", data: { accepted: true } }, draft })
    const incorrect = { kind: "text" as const, refs: ["r1"], text: "unverified" }
    assert.deepEqual(results.deliver([incorrect], draft), [draft])
    const question = { kind: "question" as const, text: "请确认口径", options: [] }
    assert.deepEqual(results.deliver([question], draft), [draft])
    assert.deepEqual(results.deliver([question, question, { kind: "draft", ref: "r1" }], draft), [draft])
    const unverified = { ...question, options: [{ label: "不可用", ref: "r8:2" }] }
    assert.deepEqual(results.deliver([unverified]), [question])
    assert.deepEqual(results.deliver([unverified], draft), [draft])
    assert.deepEqual(results.deliver([{ kind: "draft", ref: "missing" }], draft), [draft])
    assert.throws(() => results.deliver([incorrect]))
    assert.deepEqual(results.deliver([incorrect], edit), [edit])
    const valid = { ...incorrect, refs: [], text: "已生成预览" }
    assert.deepEqual(results.deliver([valid, { kind: "draft", ref: "r1" }], draft), [valid, draft])
    const evidence = { kind: "evidence" as const, ref: "r2", title: "结构", columns: [], rows: [] }
    results.add({ observation: { ref: "r2", tool: "describe_dataset", data: {} }, evidence })
    const fact = { ...valid, text: "核实了字段", refs: ["r2"] }
    assert.deepEqual(results.deliver([fact, question], draft), [evidence, fact, draft])
    assert.deepEqual(results.deliver([fact, incorrect, { kind: "draft", ref: "r8" }], draft), [evidence, fact, draft])
    const cited = { kind: "evidence" as const, ref: "r2" }
    assert.deepEqual(results.deliver([cited, cited], draft), [evidence, draft])
})

test("typed query, count and HAVING predicates survive different wording with no literal evidence", async () => {
    const catalog = { ...source, describe: async () => ({ ...schema, tables: [{ name: "shops", columns: [
        { name: "store", type: "TEXT" }, { name: "rank", type: "INTEGER" }, { name: "amount", type: "REAL" },
    ] }] }) }
    const filters = [{ field: "rank", operator: "eq", value: 2 }, { field: "amount", operator: "gt", value: 100 }]
    const cardFilters = [{ field: "store", operator: "ne", value: null }]
    const having = [{ field: "sum", operator: "gt", value: 25 }]
    const candidate = workspaceDocumentSchema.parse({ ...doc, queries: [
        { ...query, filters },
        { ...query, id: "summary", fields: ["sum"], aggregates: [{ field: "amount", fn: "sum", as: "sum" }], filters: [], having },
    ], components: [
        { ...card, filters: cardFilters },
        { type: "metric", id: "revenue", title: "销售额", queryId: "summary", field: "sum" },
    ] })
    for (const instruction of ["只统计金额超过一百、门店不为空的二级记录", "Tier two with known stores", "rank=20, state=2"]) {
        const actual = await scriptedDraft(catalog, { instruction, datasourceIds: [id] }, "create", () => candidate, "shops")
        assert.deepEqual(actual, candidate)
    }
})

test("stored values and predicates are not inferred from a new request or component title", async () => {
    const controls = [{ id: "s", field: "store", valueType: "text", operator: "eq", label: "门店", defaultValue: "west" }]
    const candidate = workspaceDocumentSchema.parse({ ...doc, queries: [{ ...query, filters: [] }],
        components: [{ id: "table", type: "table", queryId: "q", title: "东区", controls }] })
    const task = { instruction: "先选西边的店", datasourceIds: [id] }
    const actual = await scriptedDraft(source, task, "create", () => candidate, "shops")
    assert.deepEqual(actual, candidate)
})

test("retained filters survive caption edits and unused queries are rejected", async () => {
    const changed = { ...doc, queries: [{ ...doc.queries[0]!, filters: [] }] }
    const submit = (result: unknown, task: Parameters<typeof assistantInput>[0]) => scriptedTurn(source, task, task.current ? "replace" : "create", () => result, "shops")
    assertClarification(await submit(changed, { current: doc, instruction: "只改标题", datasourceIds: [id] }))
    assertClarification(await submit(changed, { current: doc, instruction: "把 store 的标题改为门店状态", datasourceIds: [id] }))
    assertClarification(await submit(changed, { current: doc, instruction: "不要清除所有固定条件", datasourceIds: [id] }))
    assert.match(assertClarification(await submit(changed, { current: doc, instruction: "移除 store 的固定条件", datasourceIds: [id] })).text, /已保存.*store/)
    const named = { ...doc, queries: [{ ...doc.queries[0]!, fields: ["名称"], filters: [{ operator: "eq" as const, field: "名称", value: "A" }] }] }
    const context = { ...source, describe: async () => ({ ...schema, tables: [{ ...schema.tables[0]!, columns: [{ name: "名称", type: "TEXT" }] }] }) }
    const cleared = { ...named, queries: [{ ...named.queries[0]!, filters: [] }] }
    const namedSubmit = (task: Parameters<typeof assistantInput>[0]) => scriptedTurn(context, task, "replace", () => cleared)
    assert.match(assertClarification(await namedSubmit({ current: named, instruction: "移除名称的筛选条件，标题保持不变", datasourceIds: [id] })).text, /已保存.*名称/)
    assertClarification(await namedSubmit({ current: named, instruction: "把名称的标题改为客户名称", datasourceIds: [id] }))
    const unused = { ...doc, queries: [...doc.queries, { ...query, id: "other" }] }
    assert.equal(workspaceDocumentSchema.safeParse(unused).success, false)
    assert.equal(storedWorkspaceDocumentSchema.safeParse(unused).success, false)
})

test("template-like TEXT literals remain bound values throughout generation and execution", async t => {
    const literal = "{{store}}"
    const candidate = workspaceDocumentSchema.parse({ ...doc, queries: [{ ...query, filters: [
        { field: "store", operator: "eq", value: literal },
    ] }] })
    const result = await scriptedDraft(source, { instruction: "按门店标识筛选", datasourceIds: [id] }, "create", () => candidate, "shops")
    const { sql, parameters } = compileQuery({ ...source.getPublic(id), config: { path: ":memory:" } }, result.queries[0]!, schema.tables)
    assert.deepEqual(parameters, [literal])
    assert.ok(!sql.includes(literal))
    const db = new Database(":memory:")
    t.after(() => db.close())
    db.exec("CREATE TABLE shops (store TEXT)")
    db.prepare("INSERT INTO shops VALUES (?), (?)").run("store", literal)
    assert.deepEqual(db.prepare(sql).all(...parameters), [{ store: literal }])
})

test("new SQL constants require a reviewable SELECT and an outer predicate cannot disappear from that preview", async () => {
    const simple = "SELECT store FROM shops WHERE store IS NOT NULL"
    const revised = simple + " AND store = 'west'"
    const extra = { field: "store", operator: "eq", value: "west" }
    const current = workspaceDocumentSchema.parse({ ...doc, queries: [{ ...query, filters: [] }] })
    for (const mode of ["create", "replace", "operations"] as const) {
        for (const layered of [false, true]) {
            const read = { ...query, id: "stores", sql: simple, filters: layered ? [extra] : [] }
            const table = { type: "table", id: "new", title: "门店清单", queryId: read.id }
            const candidate = mode === "operations" ? { operations: [
                { type: "query.add", query: read }, { type: "component.add", component: table },
            ] } : { version: 2, title: "门店", queries: [read], components: [table] }
            const task = assistantInput({ instruction: "显示门店清单", datasourceIds: [id], current: mode === "create" ? undefined : current })
            const steps = [
                ...(mode === "create" ? [] : [toolCall("describe_workspace", {})]),
                toolCall("describe_dataset", { sourceId: id, tableName: "shops" }),
                toolCall("propose_workspace", { mode, presentation: "live", candidate }),
                ...(layered ? [toolCall("replan", {}), toolCall("propose_sql", { sourceId: id, sql: revised })] : []),
            ]
            const assistant = new WorkspaceAssistant(source, () => ({
                async request(context, { tools }) {
                    const next = steps.shift()
                    assert.ok(next)
                    if (next.tool === "replan") {
                        assert.ok(tools.replan)
                        assert.ok(context && typeof context === "object" && "validation" in context)
                        assert.ok(!JSON.stringify(context).includes(extra.value))
                    }
                    return next
                },
            }))
            const blocks = await assistant.turn(task, turnOptions)
            const [preview] = blocks
            assert.ok(blocks.length === 1 && preview?.kind === "sql", `${mode} layered=${layered} produced ${preview?.kind}`)
            assert.equal(preview.operation, "select")
            assert.equal(preview.sql, layered ? revised : simple)
            assert.equal(steps.length, 0)
        }
    }
})

test("assistant creation and replacement reject an unsupported document version before accepting the draft", async () => {
    const current = { ...doc, queries: [{ ...doc.queries[0]!, filters: [] }] }
    const candidate = { ...current, title: "新标题" }
    for (const mode of ["create", "replace"] as const) {
        const task = { instruction: "使用新标题", datasourceIds: [id], current: mode === "replace" ? current : undefined }
        const submit = (version: number) => scriptedTurn(source, task, mode, () => ({ ...candidate, version }), "shops")
        assert.deepEqual(assertDraft(await submit(2)), candidate)
        assertClarification(await submit(1))
    }
})

test("targeted count edits require only the target source and preserve the rest of the document", async () => {
    const current = workspaceDocumentSchema.parse({
        ...doc, queries: [...doc.queries, { ...query, id: "q2", datasourceId: other }],
        components: [card, { ...card, id: "second", queryId: "q2" }],
    })
    const reads: string[] = []
    const edited = await scriptedDraft({
        ...source, describe: async (sourceId) => {
            reads.push(sourceId)
            if (sourceId === other) throw new Error("offline")
            return schema
        },
    }, { current, instruction: "重命名", datasourceIds: [id, other], targetComponentId: "first" }, "count", () => ({ title: "新标题" }))
    assert.deepEqual(new Set(reads), new Set([id]))
    assert.deepEqual(edited.queries, current.queries)
    assert.deepEqual(edited.components[1], current.components[1])
    assert.equal(edited.components[0]?.title, "新标题")
})

test("generation preserves source conflicts and enforces a byte budget before model invocation", async () => {
    let calls = 0
    const model = () => ({ request: async () => { calls++; return { kind: "finish", blocks: [{ kind: "text", text: "ok" }] } } })
    const conflict = new ServiceError("conflict", "版本已更新", "file_revision_conflict")
    const changed = new WorkspaceAssistant({ ...source, describe: async () => { throw conflict } }, model)
    await assert.rejects(changed.turn(assistantInput({ instruction: "显示", datasourceIds: [id] }), turnOptions), (e) => e === conflict)
    const columns = Array.from({ length: 400 }, (_, index) => ({ name: String(index), type: "TEXT", comment: "字".repeat(300) }))
    const large = new WorkspaceAssistant({ ...source, describe: async () => ({ ...schema, tables: [{ ...schema.tables[0]!, columns }] }) }, model)
    await large.turn(assistantInput({ instruction: "显示", datasourceIds: [id] }), turnOptions)
    assert.equal(calls, 1, "wide tables are not sent in the initial request")
    assertClarification(await large.turn(assistantInput({ instruction: "字".repeat(50000), datasourceIds: [id] }), turnOptions))
    assert.equal(calls, 1)
})

test("provider updates use the revision that was actually edited and preserve long API model IDs", () => {
    const state: Configuration = { version: 4, activeServiceId: null, profiles: {} }
    const model = "x".repeat(120)
    const initial = providerInput({ baseUrl: "https://example.test", model, apiKey: "test" })
    updateProvider(state, initial)
    const profile = publicProviders(state).providers.find((p) => p.provider === "custom")
    assert.ok(profile?.configured)
    assert.equal(profile.defaultModel, model)
    assert.equal(profile.models[0]?.label.length, 80)
    const input = { ...initial, revision: profile.revision }
    updateProvider(state, input)
    assert.throws(() => updateProvider(state, input), (e) => e instanceof ServiceError && e.reason === "ai_provider_revision_conflict")
})

test("typed NULL and string values are distinct regardless of language or punctuation", async () => {
    for (const value of [null, "null", "阳光", "阳光店", "07"]) {
        const candidate = workspaceDocumentSchema.parse({ ...doc, queries: [{ ...query, filters: [
            { field: "store", operator: "eq", value },
        ] }] })
        const actual = await scriptedDraft(source, { instruction: "按刚才选中的门店查看", datasourceIds: [id] },
            "create", () => candidate, "shops")
        assert.deepEqual(actual.queries[0]?.filters[0]?.value, value)
    }
})

test("describe_dataset can read subsequent relations independently of field pages", () => {
    const relations = Array.from({ length: 9 }, (_, i) => ({
        fromTable: "shops", toTable: "shops", source: "user" as const, id: String(i), mappings: [{ from: "a", to: "b" }],
    }))
    const page = describeDataset.execute({ sourceId: id, tableName: "shops", relationCursor: 8 }, {
        getDataset: () => ({ ...schema.tables[0]!, engine: "file", columns: [], relations, warnings: [] }),
    })
    assert.ok(page.ok)
    assert.deepEqual(page.data.relations.map((relation) => relation.id), ["8"])
    assert.equal(page.data.nextRelationCursor, null)
})

test("targeted lookup edits see only the authorized target columns projected by this query", async () => {
    const relationId = randomUUID()
    const queryWithLookup = {
        ...query, fields: ["store", "state"], filters: [],
        lookup: { relationId, fields: [{ as: "state", field: "status" }] },
    }
    const current = workspaceDocumentSchema.parse({ ...doc, queries: [queryWithLookup] })
    const metadata: DatasourceSchema = {
        ...schema,
        tables: [...schema.tables, { name: "catalog", kind: "table", columns: [
            { name: "id", type: "TEXT" }, { name: "status", type: "TEXT" }, { name: "private_note", type: "TEXT" },
        ] }],
        preferences: {
            ...emptyDatasourcePreferences(),
            relations: [{ id: relationId, fromTable: "shops", toTable: "catalog", mappings: [{ from: "store", to: "id" }], description: "" }],
            tables: [{ name: "catalog", description: "", columns: [{ name: "status", description: "待付款的值为 P。", origin: "user" }] }],
        },
    }
    const draft = await scriptedDraft({
        ...source, getPublic: () => ({ id, engine: "file", name: "file" }), describe: async () => metadata,
    }, { current, datasourceIds: [id], targetComponentId: "first", instruction: "只统计待付款" }, "count", (context) => {
        const serialized = JSON.stringify(context)
        assert.ok(serialized.includes("待付款的值为 P"))
        assert.ok(!serialized.includes("private_note"))
        return { filters: [{ field: "state", operator: "eq", value: "P" }] }
    })
    assert.equal(draft.components[0]?.type, "count")
})
