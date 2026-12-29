import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { assistantInput, fixturePrepareRead, fixtureSchema, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"

const id = randomUUID()
const tables = ["alpha", "beta"].map(name => ({ name, kind: "table" as const,
    columns: Array.from({ length: 40 }, (_, i) => ({ name: name + "_field_" + i, type: "INTEGER", comment: "注释".repeat(30) })),
}))
const query = { sourceId: id, sql: "SELECT alpha_field_0 FROM alpha", destination: "query" }
const delivery = { goal: "query", requirements: [{ requirement: "查询" }] }
const batch = { kind: "metadata", calls: tables.map(({ name }, index) =>
    toolCall("describe_dataset", { sourceId: id, tableName: name, ...(!index && { delivery }) })) }

for (const mode of ["mixed", "handles", "long"]) test("D19: fit the actual " + mode + " metadata window before committing evidence", async () => {
    const schema = fixtureSchema({ tables, warnings: [] })
    for (const table of schema.preferences.access.tables)
        for (const column of table.columns) column.allowAiValues = true
    // The two plain pages fit 25 KiB, while adding the 80 authorized handles crosses it.
    const limits = { ...defaultAssistantLimits, promptKiB: mode === "handles" ? 25 : 6 }
    const instruction = mode === "long" ? "核实".repeat(445) : "先查阅后交付"
    let sent = 0
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id, name: "目标", engine: "sqlite" }),
        isScopeCurrent: () => true, describe: async () => schema, prepareRead: fixturePrepareRead,
        execute: async () => { throw new Error("not a value request") },
    }, () => ({
        async request(prompt) {
            assert.ok(Buffer.byteLength(JSON.stringify(prompt)) <= limits.promptKiB * 1024)
            assert.partialDeepStrictEqual(prompt, { instruction })
            const { results } = prompt as MockContext
            sent++
            if (sent === 1) {
                if (mode === "handles") return batch
                if (mode === "mixed") return { kind: "metadata", calls: [batch.calls[0], toolCall("list_workspace_capabilities", {})] }
                return batch.calls[0]
            }
            if (mode !== "long" && sent === 2) {
                assert.equal(results.length, 0, "combined output bytes " + Buffer.byteLength(JSON.stringify(results)))
                assert.match(JSON.stringify(prompt), /分次读取/)
                return toolCall("describe_dataset", { sourceId: id, tableName: "alpha", field: "alpha_field_0" })
            }
            assert.equal(results.length, 1)
            const page = results[0]!.data as { columns: { targetRef?: string }[] }
            assert.ok(page.columns[0]?.targetRef)
            assert.ok(page.columns.length < 40)
            return toolCall("propose_sql", query)
        },
    }), { limits })
    const blocks = await assistant.turn(assistantInput({ instruction, datasourceIds: [id] }), turnOptions)
    assert.partialDeepStrictEqual(blocks[0], { kind: "sql", sql: query.sql })
    assert.equal(sent, mode === "long" ? 2 : 3)
})

for (const promptKiB of [48, 20, 6]) test(`a metadata batch must fit before registering field evidence (${promptKiB} KiB)`, async () => {
    let decisions = 0
    let preflights = 0
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id, name: "销售", engine: "sqlite" }),
        isScopeCurrent: () => true,
        describe: async () => fixtureSchema({ tables, warnings: [] }),
        prepareRead: async input => {
            preflights++
            return fixturePrepareRead(input)
        },
    }, () => ({
        async request(prompt, { finishMode }) {
            assert.ok(Buffer.byteLength(JSON.stringify(prompt)) <= promptKiB * 1024)
            if (finishMode === "explanation") return { kind: "finish", blocks: [{ kind: "explanation", text: "结构信息过大，请缩小查询范围。" }] }
            if (++decisions === 1) {
                assert.doesNotMatch(JSON.stringify(prompt), /alpha_field_0|beta_field_0/)
                return promptKiB === 6 ? batch.calls[0] : batch
            }
            const { results } = prompt as MockContext
            if (promptKiB === 20 && decisions === 2) {
                assert.match(JSON.stringify(prompt), /分次读取/)
                assert.equal(results.length, 0)
                assert.equal(preflights, 0)
                return toolCall("describe_dataset", { sourceId: id, tableName: "alpha" })
            }
            assert.equal(decisions, promptKiB === 20 ? 3 : 2)
            assert.equal(results.length, promptKiB === 48 ? 2 : 1)
            for (const [i, result] of results.entries()) {
                assert.equal(result.tool, "describe_dataset")
                const { columns } = result.data as { columns: { name: string }[] }
                if (promptKiB === 6) {
                    assert.ok(columns.length > 0 && columns.length < tables[i]!.columns.length)
                    assert.partialDeepStrictEqual(result.data, { complete: false, returned: columns.length, total: 40, nextCursor: columns.length })
                }
                const end = promptKiB === 6 ? columns.length : 40
                assert.deepEqual(columns.map(c => c.name), tables[i]!.columns.slice(0, end).map(c => c.name))
            }
            return toolCall("propose_sql", query)
        },
    }), { limits: { ...defaultAssistantLimits, promptKiB } })
    const blocks = await assistant.turn(assistantInput({ instruction: "查询第一张表", datasourceIds: [id] }), turnOptions)
    assert.equal(decisions, promptKiB === 20 ? 3 : 2)
    assert.equal(preflights, 1)
    assert.partialDeepStrictEqual(blocks[0], { kind: "sql", sql: query.sql })
})
