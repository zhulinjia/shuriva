import { redactFilters, replayPageDefaults, restoreFilters } from "../../server/ai/workspace-filter-values.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { isReadTool } from "../../server/ai/turn-reads.js"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { assistantInput, fixturePrepareRead, fixtureSchema, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const id = randomUUID()
const source = {
    getPublic: () => ({ id, name: "test", engine: "sqlite" as const }),
    isScopeCurrent: () => true,
    prepareRead: fixturePrepareRead,
    describe: async () => fixtureSchema({
        warnings: [],
        tables: [{ name: "data", columns: [{ name: "day", type: "TEXT" }, { name: "total", type: "INTEGER" }] }],
    }),
}
const current = workspaceDocumentSchema.parse({
    version: 2, title: "趋势",
    queries: [{
        id: "daily",
        datasourceId: id,
        table: "data",
        fields: ["day", "total"],
        filters: [],
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT day, total FROM data WHERE day = :p0",
        parameters: {"p0":"private-guard"},
    }],
    components: [
        { id: "trend", title: "统计", type: "chart", chartType: "line", queryId: "daily", xField: "day", yField: "total" },
        { id: "rows", title: "明细", type: "table", queryId: "daily" },
    ],
})

async function run(action: object, document = current) {
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit(input) {
            assert.ok(input && typeof input === "object" && "bindings" in input && "queries" in input)
            const { bindings, queries, ...prompt } = input
            assert.deepEqual(bindings, [{
                queryId: "daily", sourceId: id, tableName: "data", componentIds: document.components.map(c => c.id),
            }])
            assert.deepEqual(queries, document.queries.map(({ id, datasourceId, sql, parameters, limit }) => ({ id, datasourceId, sql, parameters, limit })))
            assert.doesNotMatch(JSON.stringify(prompt), /private-guard|queryId|xField|"sql"|"parameters"|SELECT day/)
            return toolCall("plan_workspace", { actions: [action] })
        },
        async request() { throw Error("A resolved view must not be planned twice") },
    }))
    const [block] = await assistant.turn(assistantInput({ current: document, datasourceIds: [id], instruction: "调整展示" }), turnOptions)
    return block
}

const add = { kind: "addView", targetId: "trend", chartType: "bar" }
test("a record view plan leaves the component title and private settings unchanged", async () => {
    const rows = { ...current.components[1], recordView: { kind: "cards", titleField: "day" },
        panel: { id: "summary", title: "概览", mode: "group", text: "private-note" } }
    const view = { kind: "list", titleField: "day" }
    const document = workspaceDocumentSchema.parse({ ...current, components: [rows] })
    let plans = 0
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit(input) {
            const prompt = input as { components: { recordView?: object }[]; invalidPlan?: string }
            assert.deepEqual(prompt.components[0]?.recordView, rows.recordView)
            assert.doesNotMatch(JSON.stringify(prompt), /private-note/)
            const change = { kind: "update", targetId: "rows", aspect: "recordView" }
            plans++
            assert.equal(prompt.invalidPlan, undefined)
            return toolCall("plan_workspace", { actions: [change] })
        },
        async request() {
            return toolCall("propose_workspace", { mode: "operations", candidate: { operations: [
                { type: "component.update", componentId: "rows", changes: { recordView: view } },
            ] } })
        },
    }))
    const [block] = await assistant.turn(assistantInput({ current: document, datasourceIds: [id], instruction: "改成列表，标题沿用日期" }), turnOptions)
    assert.ok(block?.kind === "draft")
    assert.deepEqual(block.document.components, [{ ...rows, recordView: view }])
    assert.equal(plans, 1)
})

test("a component title that equals an output field is not a record view instruction", async () => {
    const document = workspaceDocumentSchema.parse({ ...current, components: [
        { ...current.components[1], recordView: { kind: "cards", titleField: "day" } },
    ] })
    for (const title of ["day", "total", "日期"]) {
        let tries = 0
        const assistant = new WorkspaceAssistant(source, () => ({
            async planEdit() {
                tries++
                return toolCall("plan_workspace", { actions: [{ kind: "rename", targetId: "rows", title }] })
            },
            async request() { throw Error("A component rename is already fully specified") },
        }))
        const instruction = "只改组件标题为 " + title
        const [block] = await assistant.turn(assistantInput({ current: document, datasourceIds: [id], instruction }), turnOptions)
        assert.equal(tries, 1)
        assert.ok(block?.kind === "draft")
        assert.deepEqual(block.document, { ...document, components: [{ ...document.components[0], title }] })
    }
})

test("a row detail is compiled from the authorized primary key and preserves the table constraints", async () => {
    const data = { ...source, describe: async () => fixtureSchema({
        warnings: [],
        tables: [{ name: "data", columns: [{ name: "day", type: "TEXT", primaryKeyPosition: 1 }, { name: "total", type: "INTEGER" }] }],
    }) }
    const assistant = new WorkspaceAssistant(data, () => ({
        async planEdit() { return toolCall("plan_workspace", { actions: [{ kind: "addRowDetail", targetId: "rows" }] }) },
        async request() { throw Error("No extra column selection is needed") },
    }))
    const keyed = workspaceDocumentSchema.parse({ ...current, queries: current.queries.map(q => ({ ...q, identity: "day" })) })
    const input = assistantInput({ current: keyed, datasourceIds: [id], instruction: "查看明细的选中行" })
    const [block] = await assistant.turn(input, turnOptions)
    assert.ok(block?.kind === "draft" && block.document.version === 2)
    assert.deepEqual(block.document.queries, keyed.queries)
    const detail = block.document.components.at(-1)
    assert.ok(detail?.type === "detail")
    assert.deepEqual(detail.rowFrom, { componentId: "rows", keyField: "day" })
    assert.equal(detail.queryId, "daily")
    const [denied] = await new WorkspaceAssistant(source, () => ({
        async planEdit() { return toolCall("plan_workspace", { actions: [{ kind: "addRowDetail", targetId: "rows" }] }) },
        async request() { throw Error("Missing primary key") },
    })).turn(assistantInput({ current, datasourceIds: [id], instruction: input.instruction }), turnOptions)
    assert.ok(denied?.kind === "question" && denied.text.includes("主键"), JSON.stringify(denied))
    const mixed = await new WorkspaceAssistant(data, () => ({
        async planEdit() { return toolCall("plan_workspace", { actions: [
            { kind: "addView", chartType: "bar", targetId: "rows" }, { kind: "addRowDetail", targetId: "rows" },
        ] }) },
        async request() {
            return toolCall("propose_workspace", { mode: "operations", presentation: "live", candidate: { operations: [
                { type: "component.add", component: { ...current.components[0], id: "bars", chartType: "bar", title: "柱状图" } },
            ] } })
        },
    })).turn({ ...input, instruction: "为明细添加选中行详情，并在表格下方新增柱状图" }, turnOptions)
    const combined = mixed[0]
    assert.ok(combined?.kind === "draft" && combined.document.version === 2)
    assert.deepEqual(combined.document.queries, keyed.queries)
    const drawer = combined.document.components.find(c => c.type === "detail")
    assert.deepEqual(drawer?.rowFrom, detail.rowFrom)
    assert.ok(combined.document.components.some(c => c.id === "bars" && c.type === "chart" && c.chartType === "bar"))
})

test("an open plan and a specific addition plan allow the same explicit new view", async () => {
    const submit = (action: object) => new WorkspaceAssistant(source, () => ({
        async planEdit() { return toolCall("plan_workspace", { actions: [action] }) },
        async request() {
            const component = { ...current.components[0], id: "redundant" }
            return toolCall("propose_workspace", { mode: "operations", presentation: "live",
                candidate: { operations: [{ type: "component.add", component }] } })
        },
    })).turn(assistantInput({ current, datasourceIds: [id], instruction: "原图也保留" }), turnOptions)
    const revised = await submit({ kind: "other" })
    const [answer] = await submit({ kind: "add", outputs: ["line"] })
    assert.ok(answer?.kind === "draft")
    assert.deepEqual(revised, [answer])
    assert.deepEqual(answer.document, { ...current, components: [...current.components, { ...current.components[0], id: "redundant" }] })
})

test("each submitted addView action creates a distinct component, conflicting removal cannot delete the source", async () => {
    const submit = async (actions: object[]) => {
        const assistant = new WorkspaceAssistant(source, () => ({
            async planEdit() { return toolCall("plan_workspace", { actions }) },
            async request() { throw Error("This plan needs no second decision") },
        }))
        const [answer] = await assistant.turn(assistantInput({ current, datasourceIds: [id], instruction: "两种都保留" }), turnOptions)
        return answer
    }
    const both = await submit([{ ...add, chartType: "line" }, add])
    assert.ok(both?.kind === "draft")
    assert.deepEqual(both.document.components.map((item) => item.type === "chart" ? item.chartType : item.type), ["line", "line", "bar", "table"])
    for (const action of [add, { ...add, kind: "changeView" }, { kind: "update", targetId: "trend", aspect: "query" }]) {
        assert.equal((await submit([action, { kind: "remove", targetId: "trend" }]))?.kind, "question")
    }
})

test("only an explicit SQL destination can deliver an independent query after an addition plan", async () => {
    const statement = { sourceId: id, sql: "SELECT day FROM data WHERE total >= :minTotal", parameters: { minTotal: 4 } }
    const original = structuredClone(current)
    for (const explicit of [true, false]) {
        const prompts: unknown[] = []
        const assistant = new WorkspaceAssistant(source, () => ({
            async planEdit() { return toolCall("plan_workspace", { actions: [{ kind: "add", outputs: ["table"] }] }) },
            async request(context) {
                prompts.push(context)
                return toolCall("propose_sql", explicit ? { ...statement, destination: "query" } : statement)
            },
        }))
        const blocks = await assistant.turn(assistantInput({ current, datasourceIds: [id], instruction: "加一张表" }), turnOptions)
        assert.deepEqual(current, original)
        assert.equal(blocks.length, 1)
        const [result] = blocks
        if (explicit) {
            assert.equal(prompts.length, 1)
            assert.ok(result?.kind === "sql" && result.operation === "select")
            assert.equal(result.sourceId, statement.sourceId)
            assert.equal(result.table, "data")
            assert.equal(result.sql, statement.sql)
            assert.deepEqual(result.parameters, statement.parameters)
        } else {
            assert.equal(prompts.length, 1 + defaultAssistantLimits.stallLimit)
            for (const prompt of prompts.slice(1)) {
                assert.partialDeepStrictEqual(prompt, { validation: [{ tool: "propose_sql", path: ["destination"] }] })
            }
            assert.ok(result?.kind === "question" && result.blocked === "no_progress")
            assert.match(result.text, /交付方式/)
            assert.doesNotMatch(result.text, /private-guard|SELECT day|destination/)
        }
        assert.match(JSON.stringify([prompts, blocks]), /private-guard/)
    }
})

test("adding another display at any position preserves all queries, private filters and previously added views", async () => {
    for (const [position, index] of [[undefined, 1], ["start", 0], ["end", 2], ["before", 0]] as const) {
        const result = await run({ ...add, position })
        assert.ok(result?.kind === "draft" && result.document.version === 2)
        const next = result.document
        assert.deepEqual(next.queries, current.queries)
        const chart = next.components[index]
        assert.ok(chart?.type === "chart" && chart.id !== "trend")
        assert.deepEqual(chart, { ...current.components[0], id: chart.id, chartType: "bar", title: "统计（柱状图）" })
        assert.deepEqual(next.components.filter((c) => c.id !== chart.id), current.components)
        const again = await run({ ...add, title: "对照" }, next)
        assert.ok(again?.kind === "draft")
        const repeat = again.document.components.find(c => c.title === "对照")
        assert.ok(repeat && repeat.id !== chart.id)
        assert.deepEqual(again.document.components.filter(c => c.id !== repeat.id), next.components)
        assert.deepEqual(again.document.queries, current.queries)
    }
})

test("explicit replacement and copy have different effects and invalid targets never write", async () => {
    const change = await run({ ...add, kind: "changeView" })
    assert.ok(change?.kind === "draft")
    assert.deepEqual(change.document.components, [{ ...current.components[0], chartType: "bar" }, current.components[1]])
    const copy = await run({ kind: "copy", targetId: "trend" })
    assert.ok(copy?.kind === "draft")
    assert.equal(copy.document.components.length, 3)
    assert.deepEqual(copy.document.queries, current.queries)
    assert.equal((await run({ ...add, targetId: "unknown" }))?.kind, "question")
    assert.equal((await run({ ...add, kind: "changeView", targetId: "rows" }))?.kind, "question")
})

test("placement does not alter visible references during the full proposal and filter restoration", async () => {
    for (const placement of ["start", "end"]) {
        const assistant = new WorkspaceAssistant(source, () => ({
            async request() {
                const component = { ...current.components[0], id: "additional", chartType: "bar" }
                return toolCall("propose_workspace", { mode: "operations", presentation: "live",
                    candidate: { placement, operations: [{ type: "component.add", component }] } })
            },
        }))
        const [draft] = await assistant.turn(assistantInput({ current, datasourceIds: [id], instruction: "新增展示" }), turnOptions)
        assert.ok(draft?.kind === "draft")
        assert.deepEqual(draft.document.queries, current.queries)
        assert.equal(draft.document.components.at(placement === "start" ? 0 : -1)?.id, "additional")
    }
})

test("an operation on a missing component can be corrected directly, resubmitted after recovery or explained", async () => {
    const wrong = { type: "component.update", componentId: "missing", changes: { chartType: "bar" } }
    const extra = { ...current.components[0], id: "bars", chartType: "bar" }
    for (const outcome of ["corrected", "resubmitted", "limited", "explain"] as const) {
        let plans = 0
        let submissions = 0
        const assistant = new WorkspaceAssistant(source, () => ({
            async planEdit() {
                plans++
                return toolCall("plan_workspace", { actions: [{ kind: "add", outputs: ["bar"] }] })
            },
            async request(input, { tools }) {
                assert.match(JSON.stringify(input), /private-guard/)
                if (submissions === 2) {
                    assert.ok(outcome === "explain" || outcome === "resubmitted")
                    assert.ok(tools.describe_workspace && tools.describe_dataset)
                    assert.deepEqual(Object.keys(tools).filter(name => !isReadTool(name)).sort(), ["propose_workspace", "update_task_progress"])
                    assert.partialDeepStrictEqual(input, { recovery: { phase: "plan" }, validation: [{ path: ["candidate", "operations", 0, "componentId"] }] })
                    if (outcome === "explain") {
                        return { kind: "finish", blocks: [{ kind: "explanation", text: "未能按编辑计划新增图表，原图未修改。" }] }
                    }
                }
                assert.ok(tools.propose_workspace)
                if (submissions === 1) {
                    assert.ok(tools.replan)
                    assert.partialDeepStrictEqual(input, { validation: [{ path: ["candidate", "operations", 0, "componentId"] }] })
                }
                submissions++
                const corrected = outcome === "corrected" && submissions === 2 || outcome === "resubmitted" && submissions === 3
                const operation = corrected ? { type: "component.add", component: extra } : wrong
                return toolCall("propose_workspace", { mode: "operations", presentation: "live", candidate: { operations: [operation] } })
            },
        }), { limits: { ...defaultAssistantLimits, stallLimit: 1, repairs: outcome === "limited" ? 1 : null } })
        const blocks = await assistant.turn(assistantInput({ current, datasourceIds: [id], instruction: "再增加一张图" }), turnOptions)
        assert.equal(blocks.length, 1)
        const [result] = blocks
        assert.equal(plans, 1)
        assert.equal(submissions, outcome === "resubmitted" ? 3 : 2)
        if (outcome === "corrected" || outcome === "resubmitted") {
            assert.ok(result?.kind === "draft")
            assert.deepEqual(result.document.queries, current.queries)
            assert.deepEqual(result.document.components, [...current.components, extra])
        } else if (outcome === "explain") {
            assert.ok(result?.kind === "text" && result.blocked === "missing_edit")
            assert.match(result.text, /原图未修改/)
        } else {
            assert.ok(result?.kind === "question" && result.blocked === "no_progress")
            assert.match(result.text, /组件|修改范围|方案/)
        }
    }
})

test("adding a chart and removing the original keeps the protected page default on the same query", async () => {
    const filter = { id: "selected", label: "日期", field: "day", operator: "eq", valueType: "text", defaultValue: "private-guard" }
    const filtered = workspaceDocumentSchema.parse({ ...current, components: [
        { ...current.components[0], pageFilters: [filter] }, current.components[1],
    ] })
    const added = await run(add, filtered)
    assert.ok(added?.kind === "draft")
    assert.equal(added.document.components.filter(c => "pageFilters" in c && c.pageFilters?.[0]?.defaultValue === filter.defaultValue).length, 2)
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit() { return toolCall("plan_workspace", { actions: [{ kind: "remove", targetId: "trend" }] }) },
        async request() {
            return toolCall("propose_workspace", { mode: "operations", presentation: "live",
                candidate: { operations: [{ type: "component.remove", componentId: "trend" }] } })
        },
    }))
    const [removed] = await assistant.turn(assistantInput({
        current: added.document, datasourceIds: [id], instruction: "移除原折线图，保留新的柱状图",
    }), turnOptions)
    assert.ok(removed?.kind === "draft")
    assert.equal(removed.document.components.filter(c => "pageFilters" in c && c.pageFilters?.[0]?.defaultValue === filter.defaultValue).length, 1)
})

test("verified simultaneous removal and chart duplication never rebind a shared default", () => {
    const original = { ...current.components[0]!, pageFilters: [
        { id: "control", field: "day", valueType: "text", operator: "eq", label: "日期", defaultValue: "private-guard" },
    ] }
    const before = workspaceDocumentSchema.parse({ ...current, components: [original, { ...original, id: "other" }] })
    const redacted = redactFilters(before)
    const doc = redacted.current!
    assert.equal(doc.version, 2)
    const chart = doc.components[1]!
    assert.equal(chart.type, "chart")
    const next = { ...doc, components: [chart, { ...chart, id: "copy" }] }
    const restored = restoreFilters(next, replayPageDefaults(redacted, next))
    const copy = restored.components[1]!
    assert.equal(copy.type, "chart")
    assert.equal(copy.pageFilters?.[0]?.defaultValue, "private-guard")
    const moved = structuredClone(next)
    moved.components[1]!.pageFilters![0]!.field = "total"
    assert.throws(() => restoreFilters(moved, replayPageDefaults(redacted, moved)))
})
