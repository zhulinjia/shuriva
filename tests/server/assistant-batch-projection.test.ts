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
            assert.equal(results.length, promptKiB === 20 ? 1 : 2)
            for (const [i, result] of results.entries()) {
                assert.equal(result.tool, "describe_dataset")
                const { columns } = result.data as { columns: { name: string }[] }
                assert.deepEqual(columns.map(c => c.name), tables[i]!.columns.map(c => c.name))
            }
            return toolCall("propose_sql", query)
        },
    }), { limits: { ...defaultAssistantLimits, promptKiB } })
    const blocks = await assistant.turn(assistantInput({ instruction: "查询第一张表", datasourceIds: [id] }), turnOptions)
    if (promptKiB !== 6) {
        assert.equal(decisions, promptKiB === 20 ? 3 : 2)
        assert.equal(preflights, 1)
        assert.partialDeepStrictEqual(blocks[0], { kind: "sql", sql: query.sql })
    } else {
        assert.equal(decisions, 1)
        assert.equal(preflights, 0)
        assert.ok(!blocks.some(block => block.kind === "sql" || block.kind === "draft"))
        assert.match(JSON.stringify(blocks), /turn_limit/)
    }
})
