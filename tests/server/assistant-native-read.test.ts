import { unavailableExplanation, proposalDocument } from "../fixtures/assistant-input.js"
import { readableField } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import type { GenerationSources } from "../../server/ai/generation-sources.js"
import { ServiceError } from "../../server/errors.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { type WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { assertClarification, assistantInput, finishDraft, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"

const datasourceId = randomUUID()
const source = { sourceId: datasourceId, tableName: "ledger" }
const input = () => assistantInput({ instruction: "查看明细", datasourceIds: [datasourceId] })
const inspect = toolCall("describe_dataset", source)
const select = "SELECT id, amount FROM ledger"
const read = { id: "ledgerRows", datasourceId, sql: select }
const create = (query: object) => toolCall("propose_workspace", { create: {
        title: "账本",
        queries: [query], components: [{ type: "table", id: "rows", title: "账目", queryId: read.id }],
    } })

function fixture(steps: object[], verify?: (query: WorkspaceQuery) => void) {
    const columns = [{ name: "id", type: "integer", primaryKeyPosition: 1, nullable: false }, { name: "amount", type: "integer" }]
    const preferences = emptyDatasourcePreferences()
    preferences.access.tables.push({ name: "ledger", columns: columns.map(c => readableField(c.name)) })
    const requests: MockContext[] = []
    const tools: string[][] = []
    const prepared: WorkspaceQuery[] = []
    const sources: GenerationSources = {
        getPublic: id => ({ id, engine: "sqlite", name: id === datasourceId ? "source-one" : "source-two" }),
        describe: async () => ({
            tables: [{ name: "ledger", kind: "table", columns: [...columns, { name: "private_column", type: "text" }] }],
            preferences, warnings: [],
        }),
        isScopeCurrent: () => true,
        prepareRead: async query => {
            prepared.push(query)
            verify?.(query)
            const db = new DatabaseSync(":memory:")
            try {
                db.exec("CREATE TABLE ledger(id INTEGER PRIMARY KEY, amount INTEGER)")
                return { columns: db.prepare(query.sql!).columns().map(({ name, type }) => ({ name, type: type ?? "" })) }
            } finally {
                db.close()
            }
        },
    }
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context, options) {
            if (options.finishMode === "explanation") return unavailableExplanation(context, options)
            requests.push(context as MockContext)
            tools.push(Object.keys(options.tools))
            assert.ok(!Object.hasOwn(options.tools, "query_dataset"))
            const last = (context as MockContext).results?.at(-1)
            if (last?.tool === "propose_workspace") return finishDraft(last.ref)
            assert.ok(steps.length, "Unexpected model request " + JSON.stringify(context))
            return steps.shift()
        },
    }))
    return { assistant, prepared, requests, tools }
}

test("a failed database prepare reaches the model before an accepted proposal can be cited", async () => {
    const bad = { ...read, sql: "SELECT id, amount AS previous FROM ledger" }
    const patch = toolCall("repair_proposal", { revision: 1, edits: [{ path: ["candidate", "queries", 0, "sql"], op: "set", value: select }] })
    const { assistant, prepared, requests, tools } = fixture([inspect, create(bad), patch], query => {
        if (query.sql === bad.sql) throw new ServiceError("invalid_input", "数据库无法确定输出类型。", "sql_invalid")
    })
    const [block] = await assistant.turn(input(), turnOptions)
    assert.equal(block?.kind, "draft", JSON.stringify(block))
    assert.ok(tools[2]?.includes("repair_proposal") && !tools[2]?.includes("replan") && tools[2]?.includes("propose_workspace"))
    assert.deepEqual(prepared.map(q => q.sql), [bad.sql, select])
    assert.deepEqual(block.document.queries[0]?.fields, ["id", "amount"])
    assert.equal(block.document.queries[0]?.sql, select)
    assert.match(JSON.stringify(requests[2]), /数据库无法确定输出类型。/)
    assert.match(JSON.stringify(requests[2]), /AS previous/)
    assert.doesNotMatch(JSON.stringify(requests), /private_column/)
})

test("old relational projections are rejected at the model boundary", async () => {
    const old = { id: read.id, datasourceId, table: "ledger", fields: ["id"] }
    const { assistant, prepared, requests } = fixture([inspect, create(old), create(read)])
    const [block] = await assistant.turn(input(), turnOptions)
    assert.equal(block?.kind, "draft", JSON.stringify(block))
    assert.deepEqual(prepared.map(q => q.sql), [select])
    assert.partialDeepStrictEqual(requests[2],{validation:[{stage:"contract",path:["candidate","queries",0]}]})
})

test("SQL with named values passes preflight once and remains visible on later edits", async () => {
    const query = { ...read, sql: select + " WHERE amount >= :minimum", parameters: { minimum: 918273 } }
    const steps = [inspect, create(query)]
    const { assistant, prepared, requests } = fixture(steps)
    const initial = input()
    const [block] = await assistant.turn(initial, turnOptions)
    assert.equal(block?.kind, "draft", JSON.stringify(block))
    assert.deepEqual(block.document.queries[0]?.parameters, query.parameters)
    assert.equal(prepared.length, 1)
    steps.push(toolCall("describe_workspace", {}), inspect, toolCall("propose_workspace", { operations: [
            { type: "query.add", query: { id: "second", datasourceId, sql: "SELECT amount FROM ledger" } },
            { type: "component.add", component: { id: "detail", title: "金额", type: "table", queryId: "second" } },
        ] }))
    const editStart = requests.length
    const [edit] = await assistant.turn(assistantInput({ instruction: "新增金额表", current: block.document, datasourceIds: [datasourceId] }), turnOptions)
    assert.equal(edit?.kind, "draft", JSON.stringify(edit))
    assert.deepEqual(edit.document.queries[0], block.document.queries[0])
    assert.equal(edit.document.queries[1]?.sql, "SELECT amount FROM ledger")
    const editRequests = JSON.stringify(requests.slice(editStart))
    assert.match(editRequests, /918273/)
    assert.match(editRequests, /WHERE amount/)
    assert.doesNotMatch(JSON.stringify(requests), /private_column/)
})

test("an unavailable sibling never authorizes edit, writes or access to the previous workspace", async () => {
    const steps = [inspect, create(read)]
    const { assistant, requests, prepared, tools } = fixture(steps)
    const [start] = await assistant.turn(input(), turnOptions)
    assert.equal(start?.kind, "draft")
    const other = randomUUID()
    const current = structuredClone(start.document)
    current.title = "private-sibling"
    current.queries.push({ ...current.queries[0]!, id: "secret", datasourceId: other })
    current.components.push({ type: "table", id: "stale", title: "private-sibling", queryId: "secret" })
    const task = assistantInput({ current, instruction: "另查可用来源", datasourceIds: [datasourceId] })
    const at = requests.length
    steps.push(inspect, toolCall("propose_sql", { sourceId: datasourceId, sql: select, destination: "query" }))
    const [result] = await assistant.turn(task, turnOptions)
    assert.equal(result?.kind, "sql", JSON.stringify(result))
    assert.equal(result.sql, select)
    assert.equal(result.sourceId, datasourceId)
    assert.ok(!JSON.stringify(requests.slice(at)).includes(other))
    assert.doesNotMatch(JSON.stringify(requests.slice(at)), /private-sibling|secret|ledgerRows/)
    for (const names of tools.slice(at)) assert.ok(!names.some(tool => ["propose_workspace", "describe_workspace"].includes(tool)))
    for (const data of [{ sql: select }, { sql: "DELETE FROM ledger WHERE id = 1", destination: "query" }]) {
        const call = toolCall("propose_sql", { sourceId: datasourceId, ...data })
        steps.push(inspect, call, call)
        if (data.sql === select) steps.push(call, call)
        const [blocked] = await assistant.turn({ ...task, requestId: randomUUID() }, turnOptions)
        assert.equal(blocked?.kind, "question", JSON.stringify(blocked))
        assert.equal(steps.length, 0)
    }
    assert.doesNotMatch(JSON.stringify(requests.slice(at)), /private-sibling|secret|ledgerRows/)
    for (const names of tools.slice(at)) assert.ok(!names.some(tool => ["propose_workspace", "describe_workspace"].includes(tool)))
    assert.equal(prepared.length, 2)
})

test("a local SQL repair cannot change the destination or another accepted argument", async () => {
    const bad = { ...read, sql: "SELECT id, amount AS unsupported FROM ledger" }
    const patch = toolCall("repair_proposal", { revision: 1, edits: [
        { path: ["candidate", "queries", 0, "sql"], op: "set", value: select },
        { path: ["candidate", "queries", 0, "limit"], op: "set", value: 17 },
    ] })
    const { assistant, prepared } = fixture([inspect, create(bad), patch, patch, patch], query => {
        if (query.sql === bad.sql) throw new ServiceError("invalid_input", "数据库无法确定输出类型。", "sql_invalid")
    })
    assertClarification(await assistant.turn(input(), turnOptions))
    assert.deepEqual(prepared.map(q => q.sql), [bad.sql])
})

test("a complete replacement after SQL rejection validates every argument again", async () => {
    const bad = { ...read, sql: "SELECT id, amount AS unsupported FROM ledger" }
    const { assistant, prepared } = fixture([inspect, create(bad), create({ ...read, limit: 17 })], query => {
        if (query.sql === bad.sql) throw new ServiceError("invalid_input", "数据库无法确定输出类型。", "sql_invalid")
    })
    const [result] = await assistant.turn(input(), turnOptions)
    assert.ok(result?.kind === "draft")
    assert.equal(result.document.queries[0]?.limit, 17)
    assert.deepEqual(prepared.map(q => q.sql), [bad.sql, select])
})

test("a query rewrite explicitly updates obsolete columns and controls as one operation batch", async () => {
    const steps = [inspect, create(read)]
    const { assistant, prepared } = fixture(steps)
    const [start] = await assistant.turn(input(), turnOptions)
    assert.equal(start?.kind, "draft")
    const table = start.document.components[0]
    assert.ok(table?.type === "table")
    table.columns = [{ field: "id", label: "标识" }]
    table.controls = [{ id: "find", field: "id", label: "编号", operator: "eq", valueType: "integer" }]
    const current = structuredClone(start.document)
    const sql = "SELECT amount, COUNT(*) AS entries FROM ledger GROUP BY amount"
    steps.push(toolCall("describe_workspace", {}), inspect, toolCall("propose_workspace", { operations: [
            { type: "component.update", componentId: table.id, changes: { columns: [{ field: "entries", label: "笔数" }], controls: null } },
            { type: "query.replace", query: { ...read, sql } },
        ] }))
    const task = assistantInput({ current, instruction: "改为按金额分组", datasourceIds: [datasourceId] })
    const [edit] = await assistant.turn(task, turnOptions)
    assert.equal(edit?.kind, "draft", JSON.stringify(edit))
    const result = edit.document.components[0]
    assert.ok(result?.type === "table")
    assert.deepEqual(result.columns, [{ field: "entries", label: "笔数" }])
    assert.equal(result.controls, undefined)
    assert.equal(edit.document.queries[0]?.sql, sql)
    assert.deepEqual(prepared.map(q => q.sql), [select, sql])
    assert.deepEqual(current, start.document)
})

test("identical SQL on another source needs a fresh preflight on that source", async () => {
    const other = randomUUID()
    const steps = [inspect, create(read)]
    const { assistant, prepared } = fixture(steps)
    const [start] = await assistant.turn(input(), turnOptions)
    assert.equal(start?.kind, "draft")
    steps.push(toolCall("describe_workspace", {}), toolCall("describe_dataset", { ...source, sourceId: other }),
        toolCall("propose_workspace", { replace: proposalDocument({
            ...start.document, queries:[{ ...read, datasourceId: other }],
        }) }))
    const current = assistantInput({ instruction:"换一个库", datasourceIds:[datasourceId,other], current:start.document })
    const [next] = await assistant.turn(current, turnOptions)
    assert.ok(next?.kind === "draft")
    assert.equal(next.document.queries[0]?.datasourceId, other)
    assert.deepEqual(prepared.map(q=>q.datasourceId),[datasourceId,other])
    assert.equal(start.document.queries[0]?.datasourceId,datasourceId)
})
