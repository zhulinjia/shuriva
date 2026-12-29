import assert from "node:assert/strict"
import { join } from "node:path"
import { test } from "node:test"
import Database from "better-sqlite3"
import { asSchema } from "ai"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { createApplication } from "../../server/application.js"
import { queryOperation, workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput, fixtureAccess, toolCall, turnOptions } from "../fixtures/assistant-input.js"
import { createFixture } from "./fixture.js"

test("a rejected edit-mode submission can create independent metrics without changing the original workspace", async t => {
    const { directory, storage } = await createFixture(t)
    const path = join(directory, "periods.sqlite")
    const db = new Database(path)
    const day = 86_400_000
    const today = Date.parse("2026-12-28T00:00:00+08:00")
    const now = today + day / 2
    try {
        db.exec("CREATE TABLE events(actor TEXT, outcome TEXT, occurred INTEGER); CREATE TABLE reports(id INTEGER)")
        const add = db.prepare("INSERT INTO events VALUES (?, ?, ?)")
        for (const [actor, offset] of [["A", 0], ["A", 1], ["B", 2], ["B", -day], ["C", -1],
            ["D", -6 * day], ["E", -6 * day - 1], ["F", -29 * day], ["G", -29 * day - 1], ["I", day - 1]] as const) {
            add.run(actor, "success", today + offset)
        }
        add.run("H", "failed", today + 3)
    } finally { db.close() }
    const { sources } = createApplication(storage)
    t.after(() => sources.close())
    const { id } = await sources.create({ engine: "sqlite", name: "测试数据", config: { path } })
    await sources.updateMetadata(id, { revision: 0, tables: [], relations: [],
        access: fixtureAccess({ reports: ["id"], events: ["actor", "outcome", "occurred"] }) })
    const current = workspaceDocumentSchema.parse({
        version: 2, title: "诊断记录", queries: [{ id: "q", operation: queryOperation, datasourceId: id,
            sql: "SELECT id FROM reports", fields: ["id"], table: "reports" }],
        components: [{ type: "table", id: "rows", queryId: "q", title: "诊断明细" }],
    })
    const original = structuredClone(current)
    const instruction = "另建今天、昨天、最近7天、最近30天订阅成功人数统计，按北京时间含今天，用户去重。"
    const delivery = { goal: "create", requirements: [{ id: "t1", requirement: instruction }] }
    const ranges = [[today, now], [today - day, today], [today - 6 * day, now], [today - 29 * day, now]]
    const queries = ranges.map(([start, end], index) => ({
        id: "q" + index, datasourceId: id, parameters: { start, end, status: "success" },
        sql: "SELECT COUNT(DISTINCT actor) AS people FROM events WHERE outcome = :status AND occurred >= :start AND occurred < :end",
    }))
    const components = queries.map((q, i) => ({
        type: "metric", title: ["今天", "昨天", "最近7天", "最近30天"][i], queryId: q.id, id: "m" + i, field: "people",
    }))
    const proposal = { mode: "create", independent: true, candidate: { version: 2, title: "订阅人数", queries, components } }
    let requests = 0
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context, options) {
            requests++
            if (requests === 1) return toolCall("describe_dataset", { delivery, sourceId: id, tableName: "events" })
            if (options.tools.review_delivery) {
                const { expected } = context as { expected: { taskId: string; possibleRefs: string[] }[] }
                assert.equal(requests, 4)
                assert.equal(expected[0]?.possibleRefs.length, 4)
                return toolCall("review_delivery", { decision: "deliver", items: expected.map(({ taskId, possibleRefs }) =>
                    ({ taskId, status: "completed", refs: possibleRefs })) })
            }
            const contract = await asSchema(options.tools.propose_workspace!.inputSchema).jsonSchema
            assert.partialDeepStrictEqual(contract.properties?.mode, { enum: ["create"] })
            if (requests === 2) return toolCall("propose_workspace", { mode: "operations", candidate: { operations: [] } })
            assert.equal(requests, 3)
            assert.partialDeepStrictEqual(context, { validation: [{ code: "destination", path: ["mode"],
                constraint: { choices: ["create"] } }] })
            return toolCall("propose_workspace", proposal)
        },
    }))
    const blocks = await assistant.turn(assistantInput({ current, instruction, datasourceIds: [id] }), turnOptions)
    const result = blocks.find(b => b.kind === "draft")
    assert.equal(result?.mode, "create")
    assert.deepEqual(current, original)
    assert.deepEqual(result.document.components.map(c => c.type), Array(4).fill("metric"))
    const counts = []
    for (const q of result.document.queries) counts.push((await sources.execute(q))[0]?.people)
    assert.deepEqual(counts, [2, 2, 4, 6])
})
