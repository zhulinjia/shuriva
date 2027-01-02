import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { assertDraft, readProposal, scriptedReads, toolCall } from "../fixtures/assistant-input.js"

const id = randomUUID()
const inspect = toolCall("describe_dataset", { sourceId: id, tableName:"events" })
const list = { id:"list",type:"table",queryId:"q",title:"记录" }

const ranges = [
    { type: "calendar", unit: "day", offset: 0 }, { type: "calendar", unit: "day", offset: -1 },
    { type: "rolling", unit: "day", count: 7 }, { type: "rolling", unit: "day", count: 30 },
]
const cards = ranges.map((range,i) => ({id:"c"+i,queryId:"q",type:"count",title:"数量"+i,period:{field:"observed_at",range}}))
const sql = "SELECT id, observed_at FROM events"
const overview = "SELECT id, state FROM events"
const before = async () => assertDraft(await scriptedReads(id,[inspect,readProposal(id,overview,[list])]).run())

test("create, append and standalone reads share the submitted SQL and exact output names", async () => {
    const create = scriptedReads(id,[inspect,readProposal(id,sql,cards)])
    const data = assertDraft(await create.run("昨天"))
    assert.equal(data.queries[0]?.sql,sql)
    assert.deepEqual(data.components.map(c => c.type === "count" && c.period?.range),ranges)
    const existing = await before()
    const operations = [
        {type:"query.add",query:{id:"extra",datasourceId:id,sql}},
        ...cards.map(c=>({type:"component.add",component:{...c,queryId:"extra"}})),
    ]
    const edit = scriptedReads(id,[inspect,toolCall("propose_workspace",{ operations })])
    const doc = assertDraft(await edit.run("追加统计",existing))
    assert.deepEqual(doc.queries[0],existing.queries[0])
    assert.equal(doc.queries[1]?.sql,sql)
    assert.deepEqual(doc.components.slice(1).map(c => c.type === "count" && c.period?.range),ranges)
    assert.deepEqual(edit.prepared.map(query => query.sql), ranges.map(() => sql))
    assert.match(JSON.stringify(edit.requests[0]), /bindings/)
    const standalone = scriptedReads(id,[inspect,toolCall("propose_sql",{ sourceId:id,sql,destination:"query" })])
    assert.partialDeepStrictEqual((await standalone.run("单独查",existing))[0],{kind:"sql",sql})
    assert.equal(standalone.prepared[0]?.sql,sql)
    assert.deepEqual(standalone.prepared[0]?.fields,doc.queries[1]?.fields)
})

test("equivalent catalog searches do not multiply observations or reset progress",async () => {
    const task = scriptedReads(id,["event","even","eve","ev"].map(search=>toolCall("list_datasets",{search})))
    const blocks = await task.run()
    const decisions = task.requests.slice(0, -1) as { results: { ref: string }[]; progress?: { lookupStalled?: boolean } }[]
    assert.equal(decisions.length, 4)
    for (const step of decisions.slice(1)) assert.deepEqual(step.results.map(r => r.ref), ["r1"])
    assert.equal(decisions.at(-1)?.progress?.lookupStalled, true)
    assert.partialDeepStrictEqual(task.requests.at(-1), { purpose: "explain_failure", stopped: "repeat_read" })
    assert.ok(!blocks.some(b=>b.kind==="draft"))
})

test("one SQL result can back a table and a chart while preflighting just once",async () => {
    const statement = "SELECT state, SUM(amount) AS total FROM events GROUP BY state"
    const chart = { id:"chart",type:"chart",chartType:"bar",title:"趋势",queryId:"q",xField:"state",yField:"total" }
    const task = scriptedReads(id,[inspect,readProposal(id,statement,[list,chart])])
    const doc = assertDraft(await task.run())
    assert.equal(doc.queries[0]?.sql,statement)
    assert.deepEqual(doc.components.map(c=>"queryId" in c && c.queryId),["q","q"])
    assert.equal(task.prepared.length,1)
})

test("different languages and time labels never alter SQL or infer a missing period",async () => {
    for (const phrase of ["昨天","hoy","last year","7 jours","昨天以前的今天"]) {
        const task = scriptedReads(id,[inspect,readProposal(id,overview,[list])])
        const doc = assertDraft(await task.run(phrase))
        assert.equal(doc.queries[0]?.sql,overview)
        assert.equal(doc.queries[0]?.timeAxis,undefined)
        assert.deepEqual(doc.components[0],list)
    }
})

test("only an explicit create may open a separate workspace from an active draft",async () => {
    const current = await before()
    const initial = structuredClone(current)
    const task = scriptedReads(id,[toolCall("describe_workspace",{}),inspect,toolCall("propose_workspace",{operations:[{type:"component.add",component:{...cards[0],queryId:"missing"}}]})])
    assert.ok(!(await task.run("追加",current)).some(b=>b.kind==="draft"))
    assert.deepEqual(current,initial)
    assert.equal(task.prepared.length,0)
})
