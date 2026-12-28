import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { queryDatasetInputSchema, sqlReadInputSchema } from "../../server/ai/schemas/workspace-tool-input.js"
import { assertDraft, readProposal, scriptedReads, toolCall } from "../fixtures/assistant-input.js"

const id = randomUUID()
const inspect = toolCall("describe_dataset", { sourceId: id, tableName:"events" })
const list = { id:"list",type:"table",queryId:"q",title:"记录" }

const sql = "SELECT id, amount FROM events ORDER BY id"
const read = (statement = sql, options = {}) => readProposal(id, statement, [list], options)

test("only API projections accept the dataset tool contract", async () => {
    const api = { sourceId:id, tableName:"events", fields:["id"], mode:"rows" }
    assert.ok(queryDatasetInputSchema.safeParse(api).success)
    for (const extension of [{ mode:"count" }, { aggregates:[] }, { groupBy:["state"] }, { timeBucket:{} }, { lookup:{} }, { filters:[] }, { sql }]) {
        assert.equal(queryDatasetInputSchema.safeParse({ ...api, ...extension }).success,false)
    }
    const run = scriptedReads(id,[inspect,toolCall("query_dataset",api)])
    assert.ok(!(await run.run()).some(b=> b.kind === "draft"))
    assert.ok(run.contracts.every(c=>!c.includes("query_dataset")))
    assert.equal(run.prepared.length,0)
})

test("the SQL protocol rejects model-supplied metadata and runtime fields", () => {
    const input = { id:"q", datasourceId:id, sql }
    assert.ok(sqlReadInputSchema.safeParse(input).success)
    for (const key of ["fields","orderBy","table","identity","annotations","offset","distinct","filters","having","aggregates","lookup"]) {
        assert.equal(sqlReadInputSchema.safeParse({ ...input,[key]:"private" }).success,false,key)
    }
})

test("a selected native query preserves filter, sort and projection without a redundant summary", async () => {
    const task = scriptedReads(id,[inspect,read(sql,{ limit:13 })])
    const doc = assertDraft(await task.run("只看最近几天的记录"))
    assert.partialDeepStrictEqual(doc.queries[0], { sql, fields:["id","amount"],identity:"id",limit:13,filters:[],offset:0 })
    assert.equal(task.prepared.length,1)
    assert.deepEqual(task.prepared,doc.queries)
    assert.equal(task.requests.length, 2)
})

test("an omitted, wrong or unauthorized source never dispatches native SQL", async () => {
    for (const step of [read("SELECT hidden FROM events"),read("SELECT id FROM inaccessible"),read(sql,{datasourceId:randomUUID()}),read(sql,{fields:["id"]})]) {
        const task = scriptedReads(id,[inspect,step])
        assert.ok(!(await task.run()).some(b=> b.kind === "draft"))
        assert.equal(task.prepared.length,0)
        assert.doesNotMatch(JSON.stringify(task.requests.slice(0, 2)), /SELECT hidden|inaccessible/)
    }
})

test("native projections support aggregation and exact output names under each declared dialect", async () => {
    for (const engine of ["sqlite","mysql","postgresql"] as const) {
        const statement = "SELECT state, COUNT(DISTINCT id) AS population, SUM(amount) AS total FROM events GROUP BY state ORDER BY total DESC"
        const task = scriptedReads(id,[inspect,read(statement)],{ engine })
        const doc = assertDraft(await task.run())
        assert.equal(doc.queries[0]?.sql,statement)
        assert.deepEqual(doc.queries[0]?.fields,["state","population","total"])
        assert.equal(doc.queries[0]?.identity,undefined)
        assert.equal(task.prepared.length,1)
    }
})

test("standalone query parameters are preserved and preflighted without automatic execution", async () => {
    const statement = "SELECT id FROM events WHERE amount >= :minimum"
    const parameters = { minimum: 1234567 }
    const task = scriptedReads(id,[inspect,toolCall("propose_sql",{sourceId:id,sql:statement,parameters,destination:"query"})])
    const [block] = await task.run()
    assert.partialDeepStrictEqual(block,{kind:"sql",sql:statement,parameters})
    assert.deepEqual(task.prepared.map(q=>q.parameters),[parameters])
    assert.doesNotMatch(JSON.stringify(task.requests), /1234567/)
})

test("a failed projection can be replanned without spending another catalog call", async () => {
    const task = scriptedReads(id,[inspect,read("SELECT unknown_key FROM events"),toolCall("replan",{}),read()])
    const result = assertDraft(await task.run())
    assert.equal(result.queries[0]?.sql,sql)
    assert.equal(task.prepared.length,1)
    assert.match(JSON.stringify(task.requests[2]),/validation/)
    assert.match(JSON.stringify(task.requests[2]), /unknown_key/)
})

test("boolean and null predicates and quoted names all use the same SQL preflight", async () => {
    for (const predicate of ["IS TRUE","IS NOT TRUE","IS FALSE","IS NOT FALSE","IS NULL","IS NOT NULL"]) {
        const statement = "SELECT id FROM events WHERE amount " + predicate
        const task = scriptedReads(id,[inspect,read(statement)])
        assert.equal(assertDraft(await task.run()).queries[0]?.sql, statement)
        assert.equal(task.prepared.length,1)
    }
    const statement = 'SELECT id AS "null" FROM events'
    const task = scriptedReads(id,[inspect,read(statement)])
    assert.equal(assertDraft(await task.run()).queries[0]?.sql,statement)
})
