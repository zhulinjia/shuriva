import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import Database from "better-sqlite3"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import type { DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import { workspaceDocumentSchema, WORKSPACE_DOCUMENT_VERSION } from "../../shared/schemas/workspace.js"
import { ReadActionCatalog } from "../../server/actions/read-catalog.js"
import { AssistantEvidence } from "../../server/ai/evidence.js"
import { prepareSources } from "../../server/ai/generation-sources.js"
import { prepareCandidateReads } from "../../server/ai/prepare-reads.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { compileReadInput } from "../../server/ai/proposal-queries.js"
import { describeStatement, proposeSql, validateQuery } from "../../server/ai/tools/propose-sql.js"
import { compileRead } from "../../server/datasources/query-read.js"
import { executeWorkspaceComponent, validateWorkspaceForSave, type WorkspaceSources } from "../../server/workspaces/runtime.js"
import { assistantInput, fixtureAccess, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const id = randomUUID()
const signal = new AbortController().signal
const source = { id, engine: "sqlite" as const, name: "local", config: { path: ":memory:" } }
const period = { field: "created_at", range: { type: "calendar", unit: "day" } }
const table = { id: "list", title: "List", type: "table", queryId: "q" }

function fixture(db: Database.Database) {
    db.exec("CREATE TABLE sales(id INTEGER PRIMARY KEY, created_at DATE)")
    const schema: DatasourceSchema = {
        tables: [{ name: "sales", kind: "table", columns: [
            { name: "id", type: "integer", primaryKeyPosition: 1, nullable: false }, { name: "created_at", type: "date" },
        ] }],
        preferences: { ...emptyDatasourcePreferences(), access: fixtureAccess({ sales: ["id", "created_at"] }) },
        warnings: [],
    }
    const prepared: string[] = []
    const executed: unknown[][] = []
    const sources = {
        getPublic: () => source, describe: async () => schema, isScopeCurrent: () => true,
        prepareRead: async (query, _signal, options = {}, mode = "rows") => {
            const { sql } = compileRead(source, query, schema, schema.preferences, mode, options)
            prepared.push(sql)
            return { columns: db.prepare(sql).columns().map(c => ({ name: c.name })) }
        },
        execute: async (query, mode = "rows", options = {}) => {
            const { sql, parameters } = compileRead(source, query, schema, schema.preferences, mode, options)
            executed.push(db.prepare(sql).all(parameters))
            return []
        },
    } satisfies WorkspaceSources
    return { sources, prepared, executed }
}

test("a component period cannot pass AI or save preflight if the runtime cannot bind it", async t => {
    const db = new Database(":memory:")
    t.after(() => db.close())
    const { sources } = fixture(db)
    const scope = await prepareSources(sources, new Set([id]), signal)
    const query = compileReadInput({ id: "q", datasourceId: id,
        sql: "SELECT id FROM sales UNION ALL SELECT id FROM sales" }, scope.bindings, [])
    const base = { version: WORKSPACE_DOCUMENT_VERSION, title: "Test", queries: [query] }
    const before = workspaceDocumentSchema.parse({ ...base, components: [table] })
    const document = workspaceDocumentSchema.parse({ ...base, components: [{ ...table, period }] })
    await validateWorkspaceForSave(sources, before, new ReadActionCatalog())
    const problem = /唯一且明确的基表/
    await assert.rejects(executeWorkspaceComponent(sources, document, table.id), problem)
    await assert.rejects(validateWorkspaceForSave(sources, document, new ReadActionCatalog(), before), problem)
    const review = await prepareCandidateReads(scope, { kind: "draft", mode: "edit", presentation: "live", document }, before, signal)
    assert.match(review?.issue.diagnostic?.reason ?? "", problem)
})

test("a query reused by a table and filtered counts is prepared for each distinct effective read", async t => {
    const db = new Database(":memory:")
    t.after(() => db.close())
    const { sources, prepared } = fixture(db)
    const scope = await prepareSources(sources, new Set([id]), signal)
    const query = compileReadInput({ id: "q", datasourceId: id, sql: "SELECT id FROM sales" }, scope.bindings, [])
    const count = { ...table, id: "count", type: "count", period }
    const document = workspaceDocumentSchema.parse({ version: WORKSPACE_DOCUMENT_VERSION, title: "Test", queries: [query],
        components: [table, count, { ...count, id: "second" }] })
    await validateWorkspaceForSave(sources, document, new ReadActionCatalog())
    assert.equal(prepared.length, 2)
    assert.match(prepared[1]!, /COUNT\(\*\).*created_at/i)
    const expected = prepared.splice(0)
    const result = await prepareCandidateReads(scope, { kind: "draft", mode: "create", presentation: "live", document }, undefined, signal)
    assert.equal(result, undefined)
    assert.deepEqual(prepared, expected)
})

test("the assistant receives a component preflight failure and can correct the SQL before delivery", async t => {
    const db = new Database(":memory:")
    t.after(() => db.close())
    const { sources } = fixture(db)
    const sql = "SELECT id FROM sales"
    const candidate = (text: string) => toolCall("propose_workspace", { create: {
        title: "Test", queries: [{ id: "q", datasourceId: id, sql: text }],
        components: [{ ...table, period }],
    } })
    const failed = sql + " UNION ALL " + sql
    const path = ["candidate", "queries", 0, "sql"]
    const steps = [toolCall("describe_dataset", { sourceId: id, tableName: "sales" }), candidate(failed)]
    const prompts: unknown[] = []
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context, { tools }) {
            prompts.push(context)
            const next = steps.shift()
            if (next) return next
            assert.equal(prompts.length, 3)
            assert.ok(tools.repair_proposal && tools.propose_workspace)
            assert.partialDeepStrictEqual(context, {
                revision: 1, editable: [path], validation: [{ stage: "prepare", path }],
                submitted: { candidate: { queries: [{ sql: failed }] } },
            })
            return toolCall("repair_proposal", { revision: 1, edits: [{ op: "set", path, value: sql }] })
        },
    }))
    const [block] = await assistant.turn(assistantInput({ instruction: "今天的列表", datasourceIds: [id] }), turnOptions)
    assert.equal(block?.kind, "draft", JSON.stringify(block))
    assert.equal(prompts.length, 3)
    assert.match(JSON.stringify(prompts[2]), /唯一且明确的基表/)
    assert.equal(block.document.queries[0]?.sql, sql)
    assert.deepEqual(block.document.components[0]?.type === "table" && block.document.components[0].period, period)
    await executeWorkspaceComponent(sources, block.document, table.id)
})

test("the daily recharge request resumes from a repeated description and produces real daily counts without replaying a read", async t => {
    const db = new Database(":memory:")
    t.after(() => db.close())
    const { sources, executed } = fixture(db)
    db.exec("INSERT INTO sales VALUES (1, '2026-01-01'), (2, '2026-01-01'), (3, '2026-01-02')")
    const goal = "我想知道每天的充值订单数"
    const inspect = toolCall("describe_dataset", { sourceId: id, tableName: "sales" })
    const submit = toolCall("propose_workspace", { create: { title: "每天的充值订单数",
        queries:[{ datasourceId:id, sql: "SELECT DATE(created_at) AS day, COUNT(id) AS orders FROM sales GROUP BY DATE(created_at) ORDER BY day" }], components: [{ type: "table" }] } })
    const steps = [inspect, inspect, inspect, inspect, inspect, submit]
    let explanations = 0
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context, options) {
            if (options.finishMode === "explanation") {
                assert.equal(++explanations, 1)
                assert.deepEqual(options.tools, {})
                assert.partialDeepStrictEqual(context, { readSummary: { executed: 1, cached: 3 } })
                return { kind: "finish", blocks: [] }
            }
            if (steps.length === 2) assert.partialDeepStrictEqual(context, {
                dialogue: [{ user: goal, blocked: "repeat_read" }],
            })
            assert.doesNotMatch(JSON.stringify(context), /2026-01-0[12]/)
            return steps.shift()
        },
    }))
    const input = { ...assistantInput({ instruction: goal, datasourceIds: [id] }), conversationId: randomUUID() }
    let dialogueRef: string | undefined
    const stopped = await assistant.turn(input, { ...turnOptions, onDialogue(ref) { dialogueRef = ref } })
    const message = stopped.at(-1)
    assert.equal(explanations, 1)
    assert.ok(dialogueRef && message?.kind === "question" && message.blocked === "repeat_read")
    assert.match(message.text, /1 张表.*没有查询结果.*尚未生成预览/)
    assert.deepEqual(executed, [])
    const [draft] = await assistant.turn({ ...input, requestId: randomUUID(), dialogueRef,
        instruction: "sales 每条记录是一笔充值，按创建日期统计" }, turnOptions)
    assert.ok(draft?.kind === "draft")
    assert.deepEqual(executed, [])
    await executeWorkspaceComponent(sources, draft.document, draft.document.components[0]!.id)
    assert.deepEqual(executed, [[{ day: "2026-01-01", orders: 2 }, { day: "2026-01-02", orders: 1 }]])
})

test("object references use only target dependencies, while full scope and authorization are rechecked", async t => {
    const db = new Database(":memory:")
    t.after(() => db.close())
    const { sources } = fixture(db)
    const schema = await sources.describe()
    const state = { name: "state", type: "enum", enumValues: ["ready"] }
    schema.tables.push({ name: "events", kind: "table", columns: [state] })
    const ownState = { ...state }
    schema.tables[0]!.columns.push(ownState)
    schema.preferences.access = fixtureAccess({ sales: ["id", "created_at", "state"], events: ["state"] })
    let stamp = "one"
    const service = { ...sources, connectionStamp: () => stamp, describe: async () => structuredClone(schema),
        isScopeCurrent: (_id: string, revision: number) => revision === schema.preferences.revision }
    const ids = new Set([id])
    const evidence = new AssistantEvidence(service)
    const scope = await prepareSources(service, ids, signal)
    const session = randomUUID()
    const ref = evidence.block(session, scope, "list_datasets", {}, "r1")!.rows[0]!.objectRef!
    const selection = evidence.resolve(session, ref, ids)
    const open = () => prepareSources(service, ids, signal, selection.target)
    evidence.assertCurrent(await open(), selection)
    const subject = scope.dialogueSubject(selection.target!)
    assert.equal((await open()).dialogueSubject(selection.target!), subject)
    state.enumValues = ["another"]
    schema.preferences.tables.push({ name: "events", description: "Unrelated note", columns: [] })
    schema.preferences.revision++
    const stale = { reason: "ai_source_scope_changed" }
    assert.throws(() => scope.assertScopeCurrent(), stale)
    const narrowed = await open()
    evidence.assertCurrent(narrowed, selection)
    assert.notEqual(narrowed.dialogueSubject(selection.target!), subject)
    assert.equal(narrowed.getDataset(id, "events"), undefined)
    assert.doesNotMatch(JSON.stringify(narrowed.getDataset(id, "sales")), /ready|another|Unrelated note/)
    stamp = "replaced"
    const moved = await open()
    assert.throws(() => evidence.assertCurrent(moved, selection), stale)
    stamp = "one"
    ownState.enumValues = ["changed"]
    const modified = await open()
    assert.throws(() => evidence.assertCurrent(modified, selection), stale)
    ownState.enumValues = ["ready"]
    schema.preferences.access = fixtureAccess({ sales: ["id"], events: ["state"] })
    const restricted = await open()
    assert.throws(() => evidence.assertCurrent(restricted, selection), stale)
    schema.preferences.access = fixtureAccess({ events: ["state"] })
    await assert.rejects(open(), stale)
})

test("SQL destination and physical constraints are checked without issuing a grant or executing the proposal", async t => {
    const db = new Database(":memory:")
    t.after(() => db.close())
    const { sources, prepared } = fixture(db)
    const scope = await prepareSources(sources, new Set([id]), signal)
    const context = {
        sources: scope.toolSources(), getDataset: () => undefined,
        describeSql: (sourceId: string, sql: string) => describeStatement(scope.bindings, sourceId, sql),
    }
    const read = { sourceId: id, sql: "SELECT id FROM sales" }
    const write = { sourceId: id, sql: "UPDATE sales SET created_at='2026-01-15' WHERE id=1" }
    assert.equal(validateQuery.inputSchema.safeParse({ ...read, destination: "query" }).success, false)
    assert.equal(proposeSql.inputSchema.safeParse(read).success, false)
    assert.equal(validateQuery.execute(read, context).ok, true)
    assert.equal(proposeSql.execute({ ...read, destination: "mutation" }, context).ok, false)
    assert.equal(proposeSql.inputSchema.safeParse({ ...read, destination: "create" }).success, false)
    assert.equal(proposeSql.execute({ ...read, destination: "query" }, context).ok, true)
    assert.equal(proposeSql.execute({ ...write, destination: "query" }, context).ok, false)
    assert.equal(proposeSql.execute({ ...write, destination: "mutation" }, context).ok, true)
    const unsupported = validateQuery.execute({ ...read, sql: "UPDATE sales SET id=2 WHERE id=1" }, context)
    assert.ok(!unsupported.ok)
    assert.match(unsupported.message, /不支持修改主键/)
    const fn = validateQuery.execute({ ...read, sql: "SELECT printf('%s', id) AS bad FROM sales" }, context)
    assert.ok(!fn.ok)
    assert.match(fn.message, /STRFTIME/)
    assert.doesNotMatch(JSON.stringify(fn), /printf|%s|SELECT|sales/)
    assert.deepEqual(prepared, [])
})
