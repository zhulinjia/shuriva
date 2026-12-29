import { queryOperation } from "../../shared/schemas/workspace-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import type { GenerationSources } from "../../server/ai/generation-sources.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { sqlProposalBlockSchema, type AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { fixtureAccess, fixturePrepareRead, assertClarification, assistantInput, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const target = { sourceId, tableName: "ledger" }
const describe = toolCall("describe_dataset", target)
const ranking = "SELECT id, DENSE_RANK() OVER (ORDER BY amount DESC) AS ranking FROM ledger ORDER BY ranking"
const query = (sql: string, destination: "query" | "create" | "mutation" = "create") =>
    toolCall("propose_sql", { sourceId, sql, destination, title: "排名" })
const validate = (sql: string) => toolCall("validate_query", { sourceId, sql })
const input = (instruction = "按金额排名") => assistantInput({ instruction, datasourceIds: [sourceId] })

// The fixture grants schema reads but never permission to share values.
function run(steps: object[], turn = input(), mutate?: (step: number) => boolean) {
    const visible = [
        { name: "id", type: "integer", primaryKeyPosition: 1, nullable: false },
        { name: "amount", type: "integer" },
        ...Array.from({ length: 39 }, (_, i) => ({ name: "attr_" + i, type: "text" })),
    ]
    const preferences = {
        ...emptyDatasourcePreferences(),
        access: fixtureAccess({ ledger: visible.map(column => column.name) }),
    }
    const contexts: MockContext[] = []
    let reads = 0
    const tools = new Set<string>()
    const sources: GenerationSources = {
        getPublic: () => ({ id: sourceId, engine: "sqlite", name: "test" }),
        describe: async () => ({
            tables: [{ name: target.tableName, kind: "table", columns: [...visible, { name: "hidden_column", type: "text" }] }],
            preferences, warnings: [],
        }),
        prepareRead: fixturePrepareRead,
        execute: async () => { reads++; return [{ amount: "private-row" }] },
        isScopeCurrent: () => !mutate?.(contexts.length),
    }
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context, options) {
            contexts.push(context as MockContext)
            for (const name of Object.keys(options.tools)) tools.add(name)
            assert.ok(steps.length, "unexpected additional model request")
            return steps.shift()
        },
    }))
    return { result: assistant.turn(turn, turnOptions), contexts, tools, reads: () => reads }
}

test("a DISTINCT preflight and proposal cannot disclose values on a metadata-only field", async () => {
    const sql = "SELECT DISTINCT amount FROM ledger"
    const { result, contexts, reads } = run([describe, validate(sql), query(sql, "query")])
    const [proposal] = await result
    assert.ok(proposal?.kind === "sql" && proposal.operation === "select")
    assert.equal(proposal.sql, sql)
    assert.deepEqual(contexts.at(-1)?.results.find(r => r.tool === "validate_query")?.data,
        { operation: "select", table: "ledger", fields: ["amount"] })
    assert.equal(reads(), 0)
    assert.doesNotMatch(JSON.stringify(contexts), /private-row/)
})

test("validate_query exposes only result metadata and a verified advanced SELECT yields a live draft", async () => {
    const { result, contexts, tools } = run([describe, validate(ranking), query(ranking)])
    const [block] = await result
    assert.ok(block?.kind === "draft" && block.mode === "create" && block.presentation === "live", JSON.stringify(block))
    assert.equal(block.document.title, "排名")
    assert.equal(block.document.queries[0]?.sql, ranking)
    assert.deepEqual(block.document.queries[0]?.fields, ["id", "ranking"])
    assert.equal(block.document.components[0]?.type, "table")
    assert.equal(contexts.length, 3)
    const validation = contexts[2]!.results.find(result => result.tool === "validate_query")
    assert.deepEqual(validation?.data, { operation: "select", table: "ledger", fields: ["id", "ranking"] })
    assert.doesNotMatch(JSON.stringify(contexts), /hidden_column|DENSE_RANK/)
    assert.ok(tools.has("validate_query") && tools.has("propose_sql"))
})

test("the validated SELECT survives unchanged and a SQL repair cannot switch operation", async () => {
    const unchecked = query(ranking)
    const { result, contexts } = run([describe, unchecked])
    const [draft] = await result
    assert.ok(draft?.kind === "draft" && draft.document.queries[0]?.sql === ranking, JSON.stringify(draft))
    assert.equal(contexts.length, 2)
    assert.doesNotMatch(JSON.stringify(contexts), /DENSE_RANK/)
    const switched = run([describe, validate("SELECT hidden_column FROM ledger"), query("DELETE FROM ledger WHERE id=1", "mutation")])
    assert.equal((await switched.result)[0]?.kind, "question")
    const opposite = run([describe, validate("DELETE FROM ledger WHERE hidden_column=1"), query(ranking)])
    assert.equal((await opposite.result)[0]?.kind, "question")
})

test("a repeated preflight only points to the observation; the following decision owns delivery", async () => {
    const { result, contexts } = run([describe, validate(ranking), validate(ranking), query(ranking)])
    assert.equal((await result)[0]?.kind, "draft")
    assert.equal(contexts.length, 4)
    assert.deepEqual(Reflect.get(contexts[3]!, "reuse"), { tool: "validate_query", ref: "r2" })
    assert.equal(contexts[3]?.results.length, 2)
    for (const sql of [ranking, "UPDATE ledger SET amount=10 WHERE id=1"]) {
        const step = validate(sql)
        const stopped = run([describe, step, step, step, { kind: "finish", blocks: [] }])
        assert.equal(assertClarification(await stopped.result).blocked, "no_progress")
        assert.equal(stopped.contexts.length, 5)
        assert.partialDeepStrictEqual(stopped.contexts.at(-1), { purpose: "explain_failure", stopped: "no_progress",
            preflight: { operation: sql === ranking ? "select" : "mutation", executed: false } })
        assert.ok(!JSON.stringify(stopped.contexts).includes(sql))
    }
    for (const step of [validate("SELECT hidden_column FROM ledger"), query("DELETE FROM ledger WHERE hidden_column=1", "mutation")]) {
        const { result, contexts } = run([describe, step, step, step])
        const blocks = await result
        assert.equal(blocks.length, 1)
        assert.equal(blocks[0]?.kind, "question")
        assert.equal(contexts.length, 4)
        assert.doesNotMatch(JSON.stringify(blocks), /hidden_column/)
    }
})

test("read-only SQL with constants uses the same preflight for creation and independent results", async () => {
    for (const where of ["amount >= 123", "amount IS NULL", "attr_0 = 'unconfirmed'"]) {
        const sql = "SELECT id FROM ledger WHERE " + where
        const { result } = run([describe, query(sql)], input("看看账本里有哪些记录"))
        const [block] = await result
        assert.ok(block?.kind === "draft")
        assert.equal(block.document.queries[0]?.sql, sql)
        const [independent] = await run([describe, query(sql, "query")]).result
        assert.ok(independent?.kind === "sql" && independent.operation === "select")
        assert.equal(independent.sql, sql)
    }
})

test("a ranked table with a threshold preserves the original query and adds the exact proposed SELECT", async () => {
    const marker = randomUUID()
    const current = workspaceDocumentSchema.parse({
        version: 2, title: "账本",
        queries: [{ operation: queryOperation, id: "base", datasourceId: sourceId, table: "ledger", fields: ["id"],
            sql: `SELECT id FROM ledger WHERE attr_0 = '${marker}'` }],
        components: [{ type: "table", id: "list", queryId: "base", title: "列表" }],
    })
    const sql = ranking.replace("FROM ledger", "FROM ledger WHERE amount > 100")
    const edit = toolCall("propose_workspace", { mode: "operations", presentation: "live", candidate: { operations: [
        { type: "query.add", query: { id: "new", datasourceId: sourceId, sql } },
        { type: "component.add", component: { id: "added", title: "排名", type: "table", queryId: "new" } },
    ] } })
    for (const instruction of ["再加一张金额大于100的排名表", "确认按金额大于100筛选"]) {
        const turn = assistantInput({ current, datasourceIds: [sourceId], instruction })
        const { result, contexts } = run([toolCall("describe_workspace", {}), describe, edit], turn)
        const blocks = await result
        const [draft] = blocks
        assert.ok(draft?.kind === "draft")
        assert.equal(draft.document.queries.find(q => q.id === "new")?.sql, sql)
        assert.deepEqual(draft.document.queries[0], current.queries[0])
        assert.ok(JSON.stringify(contexts).includes(marker))
    }
})

test("all three mutations stop at the SQL proposal, with no execution or confirmation tool", async () => {
    for (const [operation, sql] of [
        ["insert", "INSERT INTO ledger(id,amount) VALUES(3,20)"],
        ["update", "UPDATE ledger SET amount=20 WHERE id=1"],
        ["delete", "DELETE FROM ledger WHERE id=1"],
    ] as const) {
        const { result, contexts, tools } = run([describe, validate(sql), query(sql, "mutation")], input("请生成一条修改记录的提案"))
        const blocks = await result
        assert.equal(blocks.length, 1)
        const proposal = sqlProposalBlockSchema.parse(blocks[0])
        assert.equal(proposal.operation, operation)
        assert.equal(proposal.table, "ledger")
        assert.equal(proposal.sourceId, sourceId)
        assert.equal(proposal.sql, sql)
        assert.deepEqual(contexts[2]!.results.at(-1)?.data, { operation, table: "ledger" })
        assert.doesNotMatch([...tools].join(" "), /execute|confirm|approve|authorize|prepare|grant|mutation/)
        assert.doesNotMatch(JSON.stringify(contexts), /executionId|affectedRows|confirmation/)
    }
    for (const tool of ["execute_sql", "database.execute", "confirm_sql"]) {
        const forbidden = toolCall(tool, { sourceId, sql: "DELETE FROM ledger", confirmed: true })
        const { result, contexts } = run([describe, forbidden, forbidden, forbidden])
        assertClarification(await result)
        assert.equal(contexts.length, 4)
        assert.doesNotMatch(JSON.stringify(contexts), /DELETE FROM ledger|confirmed/)
    }
})

test("unobserved and restricted columns, missing evidence and confirmation parameters cannot produce SQL proposals", async () => {
    const sql = "DELETE FROM ledger WHERE id=1"
    for (const steps of [
        [validate(sql), query(sql, "mutation")],
        [describe, validate("SELECT attr_38 FROM ledger"), query("SELECT attr_38 FROM ledger")],
        [describe, validate("SELECT hidden_column FROM ledger"), query("UPDATE ledger SET hidden_column='x' WHERE id=1", "mutation")],
        [describe, validate("DELETE FROM ledger WHERE hidden_column='x'"), query("DELETE FROM ledger WHERE attr_38='x'", "mutation")],
        [describe, validate("SELECT id FROM ledger; DELETE FROM ledger"), toolCall("propose_sql", { sourceId, sql, destination: "mutation", confirmed: true })],
    ]) {
        const { result, contexts } = run([...steps,steps.at(-1)!,steps.at(-1)!])
        const [block] = await result
        assert.equal(block?.kind, "question")
        assert.ok(contexts.some(value => "validation" in value && Array.isArray(value.validation) && value.validation.length))
        assert.doesNotMatch(JSON.stringify(contexts.slice(0, 2)), /hidden_column|attr_38/)
        assert.doesNotMatch(JSON.stringify(block), /hidden_column|attr_38/)
    }
    const { result } = run([describe, toolCall("describe_dataset", { ...target, cursor: 40 }), query("SELECT attr_38 FROM ledger")])
    assert.equal((await result)[0]?.kind, "draft")
    await assert.rejects(run([describe, query(sql, "mutation")], input(), step => step >= 2).result, { reason: "ai_source_scope_changed" })
})

test("saved SQL remains available during later turns and proposed writes retain the current workspace revision", async () => {
    const secret = randomUUID()
    const sql = `SELECT id FROM ledger WHERE attr_0 = '${secret}'`
    const document = workspaceDocumentSchema.parse({
        version: 2, title: "账本",
        queries: [{ operation: queryOperation, id: "base", datasourceId: sourceId, table: "ledger", fields: ["id"], sql }],
        components: [{ type: "table", id: "list", queryId: "base", title: "列表" }],
    })
    const workspaceId = randomUUID()
    const turn: AssistantTurn = {
        ...input("请准备修改一条记录"), surface: "edit",
        editor: { kind: "saved", workspaceId, revision: 8, localRevision: 0, document },
    }
    const { result, contexts } = run([
        toolCall("describe_workspace", {}), describe, query("UPDATE ledger SET amount=10 WHERE id=1", "mutation"),
    ], turn)
    const [block] = await result
    assert.ok(block?.kind === "sql" && block.operation === "update")
    assert.deepEqual(block.workspace, { id: workspaceId, revision: 8 })
    const sent = JSON.stringify(contexts)
    assert.match(sent, /describe_workspace/)
    assert.ok(sent.includes(secret))
    assert.match(sent, /SELECT id FROM ledger/)
    assert.equal(document.queries[0]?.sql, sql)
})

test("an assistant workspace edit retains private, versioned mutation templates without sharing them with the model", async () => {
    const marker = randomUUID()
    const template = {
        id: randomUUID(), datasourceId: sourceId, title: "private-template",
        sql: `UPDATE ledger SET attr_0='${marker}' WHERE id=2`,
    }
    const document = workspaceDocumentSchema.parse({
        version: 2, title: "账本", sqlActions: [template],
        queries: [{ operation: queryOperation, id: "base", datasourceId: sourceId, table: "ledger", fields: ["id"], sql: "SELECT id FROM ledger" }],
        components: [{ type: "table", id: "list", queryId: "base", title: "列表" }],
    })
    const turn: AssistantTurn = {
        ...input("将工作台改名为季度账本"), surface: "edit",
        editor: { kind: "saved", workspaceId: randomUUID(), revision: 9, localRevision: 0, document },
    }
    const { result, contexts } = run([
        toolCall("describe_workspace", {}),
        toolCall("propose_workspace", {
            mode: "operations", presentation: "live",
            candidate: { operations: [{ type: "workspace.rename", title: "季度账本" }] },
        }),
    ], turn)
    const [block] = await result
    assert.ok(block?.kind === "draft" && block.mode === "edit" && block.document.version === 2)
    assert.deepEqual(block.document, { ...document, title: "季度账本", sqlActions: [template] })
    const sent = JSON.stringify(contexts)
    assert.match(sent, /describe_workspace/)
    assert.doesNotMatch(sent, /sqlActions|private-template|UPDATE ledger/)
    assert.match(sent, /SELECT id FROM ledger/)
    assert.ok(!sent.includes(marker) && !sent.includes(template.id))
})

test("an authorized SQL definition supplies physical predicate evidence for mixed edits but no unseen fields", async () => {
    const marker = randomUUID()
    const sql = `SELECT id FROM ledger WHERE attr_38 = '${marker}'`
    const current = workspaceDocumentSchema.parse({
        version: 2, title: "账本",
        queries: [{ operation: queryOperation, id: "base", datasourceId: sourceId, table: "ledger", fields: ["id"], sql }],
        components: [{ type: "table", id: "list", queryId: "base", title: "列表" }],
    })
    const turn = assistantInput({ current, datasourceIds: [sourceId], instruction: "增加表格" })
    const workspace = toolCall("describe_workspace", {})
    const edit = (operations: object[], placement?: "start") => toolCall("propose_workspace", {
        mode: "operations", presentation: "live", candidate: { operations, placement },
    })
    const shared = { type: "component.add", component: { id: "copy", title: "另一个视图", type: "table", queryId: "base" } }
    const fresh = [
        { type: "query.add", query: {
            id: "new", datasourceId: sourceId, sql: "SELECT attr_38 FROM ledger",
        } },
        { type: "component.add", component: { id: "added", title: "另一张表", type: "table", queryId: "new" } },
    ]
    const unseen = [{ type: "query.add", query: { id: "new", datasourceId: sourceId, sql: "SELECT attr_37 FROM ledger" } }, fresh[1]!]
    const denied = run([workspace, edit(unseen), { kind: "finish", blocks: [{ kind: "question", text: "需要改用哪些可见列？" }] }], turn)
    assertClarification(await denied.result)
    const reuse = run([workspace, edit([shared], "start")], turn)
    const [same] = await reuse.result
    assert.ok(same?.kind === "draft" && same.mode === "edit")
    assert.deepEqual(same.document.queries, current.queries)
    assert.equal(same.document.components.length, 2)
    assert.match(JSON.stringify(reuse.contexts), /attr_38/)
    for (const step of [edit(fresh), edit(fresh, "start"), edit([...fresh, shared], "start")]) {
        for (const before of [[workspace], [workspace, describe]]) {
            const observed = run([...before, step], turn)
            const [accepted] = await observed.result
            assert.ok(accepted?.kind === "draft")
            assert.equal(accepted.document.queries[1]?.sql, "SELECT attr_38 FROM ledger")
            assert.match(JSON.stringify(observed.contexts), /attr_38/)
        }
        const verified = run([workspace, toolCall("describe_dataset", { ...target, cursor: 40 }), step], turn)
        const [accepted] = await verified.result
        assert.ok(accepted?.kind === "draft" && accepted.mode === "edit")
        assert.equal(accepted.document.queries.length, 2)
        assert.equal(accepted.document.queries.find(q => q.id === "base")?.sql, sql)
        assert.equal(accepted.document.queries.find(q => q.id !== "base")?.sql, "SELECT attr_38 FROM ledger")
        assert.ok(JSON.stringify(verified.contexts).includes(marker))
    }
})

test("syntax repair of an explicit mutation preserves its verb and only returns an unexecuted proposal", async () => {
    const broken = query("UPDATE ledger SET amount= WHERE", "mutation")
    const sql = "UPDATE ledger SET amount=20 WHERE id=1"
    const { result } = run([describe, broken, query(sql, "mutation")])
    assert.equal(sqlProposalBlockSchema.parse((await result)[0]).sql, sql)
    const changed = run([describe, broken, query("DELETE FROM ledger WHERE id=1", "mutation")])
    assert.equal(assertClarification(await changed.result).blocked, "validation")
    const initial = toolCall("describe_dataset", { ...target, delivery: { goal: "mutation", requirements: [{ requirement: "修正记录" }] } })
    const declared = run([initial, broken, query("DELETE FROM ledger WHERE id=1", "mutation"),
        { kind: "finish", blocks: [{ kind: "explanation", text: "修正改变了操作类型，已拦截，未执行。" }] }])
    const [reply] = await declared.result
    assert.ok(reply?.kind === "text" && reply.modelText && reply.blocked === "validation")
    assert.partialDeepStrictEqual(declared.contexts.at(-1), { purpose: "explain_failure",
        failedCheck: { code: "sql_destination", stage: "binding", tool: "propose_sql" } })
    assert.doesNotMatch(JSON.stringify(declared.contexts.at(-1)), /UPDATE|DELETE|ledger|instruction/)
})
