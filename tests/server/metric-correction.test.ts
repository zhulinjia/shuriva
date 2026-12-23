import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { asSchema } from "ai"
import { WorkspaceAssistant, type TurnOptions } from "../../server/ai/service.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assertClarification, assertDraft, assistantInput, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const id = randomUUID()
const table = "orders"
const range = [{ type: "rolling", unit: "day", count: 7 }, { type: "calendar", unit: "day" }, { type: "calendar", unit: "day", offset: -1 }]
const subject = "按邮箱去重统计充值人数\n先按全部订单统计，不筛状态"
const current = workspaceDocumentSchema.parse({ version: 2, title: "下单用户",
    queries: [{ id: "all", datasourceId: id, table, fields: ["email"], distinct: true }],
    components: [{ id: "list", type: "table", title: "下单用户", queryId: "all" }],
})
const marker = "never-replay-" + randomUUID()
const sources = {
    getPublic: () => ({ id, name: "测试", engine: "sqlite" as const }),
    describe: async () => ({
        preferences: emptyDatasourcePreferences(), warnings: [],
        tables: [{ name: table, columns: [{ name: "email", type: "TEXT" }, { name: "created", type: "DATETIME" }] }],
    }),
    isScopeCurrent: () => true,
}

type Scenario = {
    sourceField?: string
    alias?: string
    field?: string
    extra?: object
    format?: string
    measures?: string[]
    reply?: object
    retry?: object
    correctionSlots?: number
    replan?: boolean
}

function trial(surface: "create" | "edit", options: Scenario = {}) {
    const edit = surface === "edit"
    const task = assistantInput({ instruction: "还需要最近7天 今天 昨天 的统计", datasourceIds: [id], current: edit ? current : undefined })
    task.continuation = { previousInstruction: subject }
    const measures = options.measures ?? ["countDistinct"]
    const fields = measures.map((_fn, i) => i === 0 ? options.alias ?? "people" : "extra" + i)
    const query = { id: "agg", datasourceId: id, table, fields,
        aggregates: measures.map((fn, i) => ({ fn, field: options.sourceField ?? "email", as: fields[i] })), ...options.extra }
    const cards = range.map((period, i) => ({
        id: "m" + i, queryId: "agg", type: "metric", field: options.field ?? "email",
        title: ["最近7天", "今天", "昨天"][i], period: { field: "created", range: period },
        valueFormat: { format: options.format ?? "number" },
    }))
    const candidate = edit ? { operations: [{ type: "query.add", query }, ...cards.map(component => ({ type: "component.add", component }))] }
        : { version: 2, queries: [query], components: cards, title: "充值人数" }
    const original = structuredClone(candidate)
    const steps = [
        ...(edit ? [toolCall("describe_workspace", {})] : []),
        toolCall("describe_dataset", { sourceId: id, tableName: table }),
        toolCall("propose_workspace", { mode: edit ? "operations" : "create", presentation: "live", candidate }),
    ]
    const prompts: object[] = []
    const failures: string[][] = []
    let repair: string | undefined
    let corrections = 0
    const assistant = new WorkspaceAssistant(sources, () => ({
        async planEdit() {
            return toolCall("plan_workspace", { actions: [{ kind: "add", outputs: ["metric", "metric", "metric"] }] })
        },
        async request(raw, { tools, beforeSend }) {
            beforeSend(Buffer.byteLength(JSON.stringify(raw)))
            prompts.push(raw as object)
            if (steps.length) return steps.shift()
            if (options.replan) {
                assert.deepEqual(Object.keys(tools), ["replan"])
                assert.ok(raw && typeof raw === "object" && "validation" in raw)
                return { kind: "finish", blocks: [{ kind: "question", text: "用哪个字段统计人数？", options: [] }] }
            }
            assert.deepEqual(Object.keys(tools), ["repair_workspace", "replan"])
            const schema = await asSchema(tools.repair_workspace!.inputSchema).jsonSchema
            assert.ok(!JSON.stringify(schema).includes(marker))
            assert.deepEqual(schema.required, Array.from({ length: options.correctionSlots ?? 3 }, (_, i) => "fix" + (i + 1)))
            if (corrections++ > 0) {
                assert.partialDeepStrictEqual(raw, { validation: [{ code: "invalid_value", path: ["fix1"] }] })
                return options.retry ?? options.reply
            }
            return options.reply
        },
    }))
    async function run(overrides?: Partial<TurnOptions>) {
        const blocks = await assistant.turn(task, {
            ...turnOptions, onUsage: usage => { repair = usage.repair },
            onDraftRejected(issues) { failures.push(issues.map(issue => issue.path.join("."))) },
            ...overrides,
        })
        assert.deepEqual(candidate, original)
        assert.ok(!JSON.stringify([prompts, failures]).includes(marker))
        return { blocks, repair, failures, calls: prompts.length }
    }
    return run
}

const fixes = (answer: string) => toolCall("repair_workspace", { fix1: answer, fix2: answer, fix3: answer })

for (const surface of ["create", "edit"] as const) {
    test(surface + " requires model selection before binding explicit source names to a single aggregate", async () => {
        const { blocks, repair, failures, calls } = await trial(surface, { reply: fixes("countDistinct") })()
        assert.equal(repair, "accepted")
        assert.equal(calls, surface === "create" ? 3 : 4)
        const offset = surface === "create" ? 0 : 1
        assert.deepEqual(failures, [range.flatMap((_, i) => ["valueFormat", "field"].map(key => "components." + (i + offset) + "." + key))])
        const document = assertDraft(blocks)
        if (offset) assert.deepEqual(document.components[0], current.components[0])
        assert.deepEqual(document.queries.at(-1)?.aggregates, [{ fn: "countDistinct", field: "email", as: "people" }])
        assert.deepEqual(document.queries.at(-1)?.filters, [])
        assert.deepEqual(document.components.slice(offset).map(card => card.type === "metric" && [card.field, card.period]), range.map(r =>
            ["people", { field: "created", range: r }]))
    })
}

test("a single projected function is never substituted for an explicit binding without a valid model choice", async () => {
    const options = { field: "countDistinct", alias: marker }
    const rejected = await trial("create", { ...options, reply: fixes("count") })()
    assert.equal(rejected.repair, "attempted")
    assertClarification(rejected.blocks)
    const accepted = await trial("create", { ...options, reply: fixes("countDistinct") })()
    assert.equal(accepted.repair, "accepted")
    assert.ok(assertDraft(accepted.blocks).components.every(card => card.type === "metric" && card.field === marker))
})

test("the model selects the output and incompatible count format independently in one request", async () => {
    const reply = toolCall("repair_workspace", {
        fix1: "countDistinct", fix2: "number", fix3: "countDistinct", fix4: "plain", fix5: "countDistinct", fix6: "number",
    })
    const result = await trial("create", { format: "currency", reply, correctionSlots: 6 })()
    assert.equal(result.calls, 3)
    assert.equal(result.repair, "accepted")
    assert.deepEqual(assertDraft(result.blocks).components.map(c => c.type === "metric" && [c.field, c.valueFormat?.format]),
        [["people", "number"], ["people", "plain"], ["people", "number"]])
})

test("multiple measures on one column only allow choosing among existing operations, including after a rejected choice", async () => {
    const options = { measures: ["count", "countDistinct"], alias: marker }
    const corrected = await trial("edit", { ...options, reply: fixes("countDistinct") })()
    assert.equal(corrected.calls, 4)
    assert.equal(corrected.repair, "accepted")
    assert.ok(assertDraft(corrected.blocks).components.slice(1).every(card => card.type === "metric" && card.field === "extra1"))
    const failed = await trial("edit", { ...options, reply: fixes("sum") })()
    assert.equal(failed.calls, 5)
    assert.equal(failed.repair, "attempted")
    assertClarification(failed.blocks)
    const retried = await trial("edit", { ...options, reply: fixes("sum"), retry: fixes("countDistinct") })()
    assert.equal(retried.calls, 5)
    assert.equal(retried.repair, "accepted")
    assert.ok(assertDraft(retried.blocks).components.slice(1).every(card => card.type === "metric" && card.field === "extra1"))
})

test("an incompatible count format can be corrected without changing the period or function", async () => {
    const { blocks, repair, calls } = await trial("create", { field: "people", format: "currency", reply: fixes("number") })()
    assert.equal(calls, 3)
    assert.equal(repair, "accepted")
    const doc = assertDraft(blocks)
    assert.ok(doc.components.every(card => card.type === "metric" && card.field === "people" && card.valueFormat?.format === "number"))
    assert.equal(doc.queries[0]?.aggregates?.[0]?.fn, "countDistinct")
})

test("metric repairs preserve typed filters and reject unobserved fields and cancelled repairs", async () => {
    for (const options of [{ sourceField: marker, field: marker }, { field: marker }, { extra: { datasourceId: randomUUID() } }]) {
        const { blocks, repair, calls } = await trial("create", { ...options, replan: true })()
        assert.equal(repair, "attempted")
        assert.equal(calls, 3)
        assertClarification(blocks)
    }
    const { blocks } = await trial("edit", { extra: { filters: [{ field: "email", operator: "eq", value: marker }] }, reply: fixes("countDistinct") })()
    assert.deepEqual(assertDraft(blocks).queries.find(q => q.id === "agg")?.filters, [{ field: "email", operator: "eq", value: marker }])
    const stop = new AbortController()
    await assert.rejects(trial("edit")({ signal: stop.signal, onDraftRejected: () => stop.abort() }), { reason: "ai_cancelled" })
})
