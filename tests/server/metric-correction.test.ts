import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { assertDraft, readProposal, scriptedReads, toolCall } from "../fixtures/assistant-input.js"

const id = randomUUID()
const inspect = toolCall("describe_dataset", { sourceId: id, tableName:"events" })


const sql = "SELECT COUNT(DISTINCT state) AS people, COUNT(id) AS entries FROM events"
const metric = (field?:string) => ({ id:"one",queryId:"q",type:"metric",title:"求和",field })
const read = (field?:string) => readProposal(id,sql,[metric(field)])

test("the model selects an explicit SQL alias even when the title describes a different operation", async () => {
    for (const field of ["people","entries"]) {
        const task = scriptedReads(id,[inspect,read(field)])
        const doc = assertDraft(await task.run("计算平均值"))
        assert.equal(doc.queries[0]?.sql,sql)
        assert.deepEqual(doc.queries[0]?.fields,["people","entries"])
        assert.partialDeepStrictEqual(doc.components[0],metric(field))
    }
})

test("an unknown or omitted metric output yields feedback, never a guessed binding", async () => {
    for (const field of ["count","unknown_key",undefined]) {
        const task = scriptedReads(id,[inspect,read(field)])
        assert.ok(!(await task.run()).some(b => b.kind === "draft"))
        assert.equal(task.prepared.length,0)
        assert.match(JSON.stringify(task.requests[2]), /field/)
    }
})

test("an explicit replan can rebind a rejected metric without changing either aggregate",async () => {
    const task = scriptedReads(id,[inspect,read("private_key"),toolCall("replan",{}),read("entries")])
    const doc = assertDraft(await task.run())
    assert.equal(doc.queries[0]?.sql,sql)
    assert.partialDeepStrictEqual(doc.components[0],metric("entries"))
    assert.equal(task.prepared.length,1)
    assert.doesNotMatch(JSON.stringify(task.requests),/private_key/)
})

test("a single SQL metric requires its declared output name and preserves its label without injecting a format", async () => {
    const one = "SELECT COUNT(DISTINCT state) AS people FROM events"
    const fieldLabels = [{field:"people",label:"人数"}]
    const task = scriptedReads(id,[inspect,readProposal(id,one,[{...metric("people"),fieldLabels}])])
    const doc = assertDraft(await task.run())
    assert.equal(doc.queries[0]?.sql,one)
    assert.partialDeepStrictEqual(doc.components[0],{field:"people",fieldLabels})
})

test("an invalid metric in a multi-card candidate prevents any partial delivery",async () => {
    const task = scriptedReads(id,[inspect,readProposal(id,sql,[metric("people"),{...metric("absent"),id:"second"}])])
    const result = await task.run()
    assert.ok(!result.some(b => b.kind === "draft"))
    assert.equal(task.prepared.length,0)
})
