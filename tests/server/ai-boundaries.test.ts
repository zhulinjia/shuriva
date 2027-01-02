import { assertClarification, assertDraft, assistantInput, scriptedDraft, toolCall, turnOptions, fixtureAccess,
    fixturePrepareRead, finishDraft, type MockContext, proposalDocument } from "../fixtures/assistant-input.js"
import type { GenerationSources } from "../../server/ai/generation-sources.js"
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
    preferences: { ...emptyDatasourcePreferences(), access: fixtureAccess({ shops: ["store"] }) },
}
const query = {
    id: "q",
    datasourceId: id,
    table: "shops",
    fields: ["store"],
    filters: [],
    operation: { id: "data.query", version: 2 } as const,
    sql: "SELECT store FROM shops",
}
const card = { type: "count", id: "first", title: "门店", queryId: "q" }
const doc = workspaceDocumentSchema.parse({ version: 3, title: "门店", queries: [query], components: [card] })
const source = { getPublic: (id: string) => ({ id, engine: "sqlite" as const, name: "样例" }),
    describe: async () => schema, isScopeCurrent: () => true, prepareRead: fixturePrepareRead }

const read = { id: query.id, datasourceId: id, sql: query.sql }
type Task = Parameters<typeof assistantInput>[0]

async function propose(task: Task, candidate: object, mode: "create" | "replace" | "operations" = "create",
    sources: GenerationSources = source) {
    const input = assistantInput(task)
    const steps = [...(task.current ? [toolCall("describe_workspace", {})] : []),
        toolCall("describe_dataset", { sourceId: id, tableName: "shops" }),
        toolCall("propose_workspace", mode === "operations" ? candidate : { [mode]: candidate })]
    const prompts: MockContext[] = []
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            const prompt = context as MockContext
            prompts.push(prompt)
            const next = steps.shift()
            if (next) return next
            const last = prompt.results.at(-1)
            if (last?.tool === "propose_workspace" && (last.data as { accepted?: boolean }).accepted) return finishDraft(last.ref)
            return { kind: "finish", blocks: [{ kind: "question", text: "方案待核实", options: [] }] }
        },
    }))
    const blocks = await assistant.turn(input, turnOptions)
    return { blocks, prompts }
}

test("new previews use the sole checked document without delivering invalid citations or changing saved edits", () => {
    const results = new TurnResults()
    const draft = { kind: "draft" as const, mode: "create" as const, document: doc }
    const edit = { ...draft, mode: "edit" as const }
    results.add({ observation: { ref: "r1", tool: "propose_workspace", data: { accepted: true } }, draft })
    const incorrect = { kind: "text" as const, refs: ["r1"], text: "unverified" }
    assert.deepEqual(results.deliver([incorrect], draft), [draft])
    const question = { kind: "question" as const, text: "请确认口径", options: [] }
    assert.deepEqual(results.deliver([question], draft), [draft, question])
    assert.throws(() => results.deliver([question, question, { kind: "draft", ref: "r1" }], draft), { reason: "ai_invalid_response" })
    const unverified = { ...question, options: [{ label: "不可用", ref: "r8:2" }] }
    assert.throws(() => results.deliver([unverified]), { reason: "ai_invalid_reference" })
    assert.deepEqual(results.deliver([unverified], draft), [draft, question])
    assert.deepEqual(results.deliver([{ kind: "draft", ref: "missing" }], draft), [draft])
    assert.throws(() => results.deliver([incorrect]))
    assert.deepEqual(results.deliver([incorrect], edit), [edit])
    const valid = { ...incorrect, refs: [], text: "已生成预览" }
    assert.deepEqual(results.deliver([valid, { kind: "draft", ref: "r1" }], draft), [valid, draft])
    const evidence = { kind: "evidence" as const, ref: "r2", title: "结构", columns: [], rows: [] }
    results.add({ observation: { ref: "r2", tool: "describe_dataset", data: {} }, evidence })
    const fact = { ...valid, text: "核实了字段", refs: ["r2"] }
    assert.deepEqual(results.deliver([fact, question], draft), [evidence, fact, draft, question])
    assert.deepEqual(results.deliver([fact, incorrect, { kind: "draft", ref: "r8" }], draft), [evidence, fact, draft])
    const cited = { kind: "evidence" as const, ref: "r2" }
    assert.deepEqual(results.deliver([cited, cited], draft), [evidence, draft])
})

test("typed query, count and HAVING predicates survive different wording with no literal evidence", async () => {
    const tables = [{ name: "shops", kind: "table" as const, columns: [
        { name: "store", type: "TEXT" }, { name: "tier", type: "INTEGER" }, { name: "amount", type: "REAL" },
    ] }]
    const preferences = { ...emptyDatasourcePreferences(), access: fixtureAccess({ shops: ["store", "tier", "amount"] }) }
    const catalog = { ...source, describe: async () => ({ ...schema, tables, preferences }) }
    const reads = [
        { ...read, sql: "SELECT store FROM shops WHERE tier = :tier AND amount > :min", parameters: { tier: 2, min: 100 } },
        { ...read, id: "summary", sql: "SELECT SUM(amount) AS total FROM shops HAVING SUM(amount) > :min", parameters: { min: 25 } },
    ]
    const components = [
        { ...card, filters: [{ field: "store", operator: "ne", value: null }] },
        { type: "metric", id: "revenue", title: "销售额", queryId: "summary", field: "total" },
    ]
    for (const instruction of ["只统计金额超过一百、门店不为空的二级记录", "Tier two with known stores", "rank=20, state=2"]) {
        const turn = await propose({ instruction, datasourceIds: [id] }, { ...proposalDocument(doc), queries: reads, components }, "create", catalog)
        const actual = assertDraft(turn.blocks)
        assert.deepEqual(actual.queries.map(({ sql, parameters }) => ({ sql, parameters })), reads.map(({ sql, parameters }) => ({ sql, parameters })))
        assert.deepEqual(actual.components, components)
    }
})

test("stored values and predicates are not inferred from a new request or component title", async () => {
    const controls = [{ id: "s", field: "store", operator: "eq", label: "门店", defaultValue: "west" }]
    const components = [{ id: "table", type: "table", queryId: "q", title: "东区", controls }]
    const task = { instruction: "先选西边的店", datasourceIds: [id] }
    const actual = assertDraft((await propose(task, { ...proposalDocument(doc), queries: [read], components })).blocks)
    assert.deepEqual(actual.components, [{ ...components[0], controls: [{ ...controls[0], valueType: "text" }] }])
    assert.deepEqual(actual.queries, doc.queries)
})

test("retained filters survive caption edits and unused queries are rejected", async () => {
    for (const field of ["store", "名称"]) {
        const metadata: DatasourceSchema = {
            ...schema, tables: [{ ...schema.tables[0]!, columns: [{ name: field, type: "TEXT" }] }],
            preferences: { ...schema.preferences, access: fixtureAccess({ shops: [field] }) },
        }
        const context = { ...source, describe: async () => metadata }
        const sql = 'SELECT "' + field + '" FROM shops'
        const current = workspaceDocumentSchema.parse({ ...doc, queries: [{ ...query, fields: [field],
            sql: sql + ' WHERE "' + field + '" = :p', parameters: { p: "stored_value" } }] })
        const caption = { ...proposalDocument(doc), title: "新标题", queries: [{ id: query.id }] }
        const rename = await propose({ current, instruction: "只改标题", datasourceIds: [id] }, caption, "replace", context)
        assert.deepEqual(assertDraft(rename.blocks).queries, current.queries)
        assert.match(JSON.stringify(rename.prompts), /stored_value/)
        for (const instruction of ["只改标题", "把" + field + "的标题改为门店状态", "不要清除所有固定条件", "移除" + field + "的固定条件"]) {
            const turn = await propose({ current, instruction, datasourceIds: [id] },
                { ...proposalDocument(doc), queries: [{ ...read, sql }] }, "replace", context)
            const result = assertDraft(turn.blocks)
            assert.equal(result.queries[0]?.sql, sql)
            assert.equal(result.queries[0]?.parameters, undefined)
            assert.match(JSON.stringify(turn.prompts), /stored_value/)
        }
    }
    const unused = { ...doc, queries: [...doc.queries, { ...query, id: "other" }] }
    assert.equal(workspaceDocumentSchema.safeParse(unused).success, false)
    assert.equal(storedWorkspaceDocumentSchema.safeParse(unused).success, false)
})

test("template-like TEXT literals remain bound values throughout generation and execution", async t => {
    const literal = "{{store}}"
    const candidate = { ...proposalDocument(doc), queries: [{ ...read, sql: read.sql + " WHERE store = :value", parameters: { value: literal } }] }
    const turn = await propose({ instruction: "按门店标识筛选", datasourceIds: [id] }, candidate)
    const result = assertDraft(turn.blocks)
    const { sql, parameters } = compileQuery({ ...source.getPublic(id), config: { path: ":memory:" } }, result.queries[0]!, schema.tables)
    assert.deepEqual(parameters, [literal])
    assert.ok(!sql.includes(literal))
    const db = new Database(":memory:")
    t.after(() => db.close())
    db.exec("CREATE TABLE shops (store TEXT)")
    db.prepare("INSERT INTO shops VALUES (?), (?)").run("store", literal)
    assert.deepEqual(db.prepare(sql).all(...parameters), [{ store: literal }])
})

test("fixed predicates survive preflight and obsolete outer filters cannot disappear from a preview", async () => {
    const simple = "SELECT store FROM shops WHERE store IS NOT NULL"
    const revised = simple + " AND store = :state"
    for (const mode of ["create", "replace", "operations"] as const) {
        const table = { type: "table", id: "new", title: "门店清单", queryId: "stores" }
        const candidate = (query: object) => mode === "operations" ? { operations: [
            { type: "query.add", query }, { type: "component.add", component: table },
        ] } : { title: "门店", queries: mode === "replace" ? [{ id: read.id }, query] : [query],
            components: mode === "replace" ? [card, table] : [table] }
        const task = { instruction: "显示门店清单", datasourceIds: [id], current: mode === "create" ? undefined : doc }
        const item = { ...read, id: "stores", sql: simple }
        const obsolete = await propose(task, candidate({ ...item, filters: [{ field: "store", operator: "eq", value: "west" }] }), mode)
        assert.ok(!obsolete.blocks.some(b => b.kind === "draft" || b.kind === "sql"))
        assert.doesNotMatch(JSON.stringify(obsolete.prompts), /west/)
        for (const next of [item, { ...item, sql: revised, parameters: { state: "west" } }]) {
            const turn = await propose(task, candidate(next), mode)
            const approved = assertDraft(turn.blocks)
            assert.partialDeepStrictEqual(approved.queries.find(q => q.id === next.id), next)
            if (task.current) assert.deepEqual(approved.queries[0], task.current.queries[0])
        }
    }
})

test("assistant creation and replacement reject any model-supplied document version before accepting the draft", async () => {
    for (const mode of ["create", "replace"] as const) {
        const task = { instruction: "使用新标题", datasourceIds: [id], current: mode === "replace" ? doc : undefined }
        const candidate = { ...proposalDocument(doc), title: "新标题", queries: [mode === "replace" ? { id: "q" } : read] }
        assert.deepEqual(assertDraft((await propose(task, candidate, mode)).blocks), { ...doc, title: candidate.title })
        for (const version of [1, doc.version]) {
            const invalid = await propose(task, { ...candidate, version }, mode)
            assertClarification(invalid.blocks)
            assert.ok(!invalid.blocks.some(b => b.kind === "draft"))
        }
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
    const large = new WorkspaceAssistant({ ...source, describe: async () => ({
        ...schema, tables: [{ ...schema.tables[0]!, columns }],
        preferences: { ...schema.preferences, access: fixtureAccess({ shops: columns.map(c => c.name) }) },
    }) }, model)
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
        const item = { ...read, sql: read.sql + " WHERE store = :value", parameters: { value } }
        const turn = await propose({ instruction: "按刚才选中的门店查看", datasourceIds: [id] }, { ...proposalDocument(doc), queries: [item] })
        const actual = assertDraft(turn.blocks)
        assert.equal(actual.queries[0]?.parameters?.value, value)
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

test("targeted join edits see only the authorized target columns projected by this query", async () => {
    const relationId = randomUUID()
    const queryWithLookup = {
        ...query, fields: ["store", "state"], filters: [],
        sql: "SELECT s.store, c.status AS state FROM shops s LEFT JOIN catalog c ON s.store = c.id",
    }
    const current = workspaceDocumentSchema.parse({ ...doc, queries: [queryWithLookup] })
    const metadata: DatasourceSchema = {
        ...schema,
        tables: [...schema.tables, { name: "catalog", kind: "table", columns: [
            { name: "id", type: "TEXT", primaryKeyPosition: 1, nullable: false }, { name: "status", type: "TEXT" }, { name: "private_note", type: "TEXT" },
        ] }],
        preferences: {
            ...emptyDatasourcePreferences(),
            access: fixtureAccess({ shops: ["store"], catalog: ["id", "status"] }),
            relations: [{ id: relationId, fromTable: "shops", toTable: "catalog", mappings: [{ from: "store", to: "id" }], description: "" }],
            tables: [{ name: "catalog", description: "", columns: [{ name: "status", description: "待付款的值为 P。", origin: "user" }] }],
        },
    }
    const input = assistantInput({ current, datasourceIds: [id], targetComponentId: "first", instruction: "只统计待付款" })
    const assistant = new WorkspaceAssistant({
        ...source, getPublic: () => ({ id, engine: "file", name: "file" }), describe: async () => metadata,
    }, () => ({
        async request(context) {
            const { results } = context as MockContext
            const serialized = JSON.stringify(context)
            assert.doesNotMatch(serialized, /private_note|待付款的值为 P/)
            assert.match(serialized, /LEFT JOIN catalog/)
            if (!results.length) return toolCall("describe_workspace", {})
            assert.match(serialized, /"state"/)
            assert.doesNotMatch(JSON.stringify(results), /private_note/)
            if (results.at(-1)?.tool === "propose_workspace") return finishDraft(results.at(-1)!.ref)
            return toolCall("propose_workspace", { operations:[{ type: "component.update", componentId: "first", changes: { filters: [{ field: "state", operator: "eq", value: "P" }] } }] })
        },
    }), { assertSavedEditor: () => current })
    const initial = assertDraft(await assistant.turn(input, turnOptions))
    assert.deepEqual(initial.queries, current.queries)
    const editor = { ...input.editor!, kind: "saved" as const, workspaceId: randomUUID(), revision: 1 }
    const draft = assertDraft(await assistant.turn({ ...input, requestId: randomUUID(), editor }, turnOptions))
    assert.equal(draft.components[0]?.type, "count")
    assert.deepEqual(draft.components[0]?.filters, [{ field: "state", operator: "eq", value: "P" }])
    assert.deepEqual(draft.queries, current.queries)
})
