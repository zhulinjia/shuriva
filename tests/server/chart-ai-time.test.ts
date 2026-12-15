import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { displayScope } from "../../server/ai/display-scope.js"
import { matchesPlan } from "../../server/ai/edit-result.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { additionScope, matchesAddition, prepareWorkspaceEdit } from "../../server/ai/workspace-edit.js"
import { describeVersionChanges } from "../../server/workspaces/version-changes.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceV2DocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput, finishDraft, scriptedDraft, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"

const id = randomUUID()
const source = {
    getPublic: () => ({ id, name: "test", engine: "sqlite" as const }),
    isScopeCurrent: () => true,
    describe: async () => ({
        preferences: emptyDatasourcePreferences(), warnings: [],
        tables: [{ name: "data", columns: [
            { name: "created", type: "DATETIME" }, { name: "user", type: "INTEGER" }, { name: "state", type: "TEXT" },
        ] }],
    }),
}
const query = {
    id: "q", datasourceId: id, table: "data", fields: ["day", "total"],
    timeBucket: { field: "created", as: "day", unit: "day" }, groupBy: ["day"],
    aggregates: [{ field: "user", fn: "countDistinct", as: "total" }],
    orderBy: { field: "day", direction: "asc" },
}
const custom = { range: "custom", from: "2025-02-01", to: "2025-02-28", unit: "week", fill: "zero" }
const chart = {
    id: "trend", type: "chart", title: "趋势", chartType: "line", queryId: "q", xField: "day", yField: "total",
    time: custom, fieldLabels: [{ field: "total", label: "人数" }], valueFormat: { format: "number" },
}
const original = workspaceV2DocumentSchema.parse({
    version: 2, title: "统计", queries: [{ ...query, filters: [{ field: "state", operator: "eq", value: "private-value" }] }],
    components: [chart, { ...chart, id: "bars", chartType: "bar", time: { range: "last7" } }],
})
test("previous instructions and goals cannot echo saved unit or alternate date spellings", () => {
    const full = workspaceV2DocumentSchema.parse({ ...original, components: [{ ...chart, appearance: { unit: "内部单位" } }] })
    const { project } = displayScope(undefined, undefined, full)
    for (const text of ["原图从 2025年2月1日 开始", "到2025/2/28", "起点２０２５－２－１", "沿用内部单位"]) {
        assert.equal(project(text), undefined)
    }
    assert.equal(project("改成柱状图"), "改成柱状图")
})

const task = { datasourceIds: [id], instruction: "按月统计", current: original }
const change = (time: object) => ({ type: "component.update", componentId: chart.id, changes: { time } })
const action = { kind: "update", targetId: chart.id, aspect: "time" } as const
const privateValues = /2025-02-01|2025-02-28|private-value/

test("a time-only edit hides private dates and keeps the original query, labels and other chart intact", async () => {
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit(input) {
            assert.doesNotMatch(JSON.stringify(input), privateValues)
            return toolCall("plan_workspace", { actions: [action] })
        },
        async request(input) {
            assert.doesNotMatch(JSON.stringify(input), privateValues)
            const { results } = input as MockContext
            if (!results.length) return toolCall("describe_workspace", {})
            assert.match(JSON.stringify(results), /"range":"custom"/)
            return toolCall("propose_workspace", { mode: "operations", candidate: { operations: [change({ unit: "month" })] } })
        },
    }))
    const [block] = await assistant.turn(assistantInput(task), turnOptions)
    assert.ok(block?.kind === "draft")
    assert.deepEqual(block.document, { ...original, components: [{ ...chart, time: { ...custom, unit: "month" } }, original.components[1]] })
    assert.deepEqual(describeVersionChanges(original, block.document), ["「趋势」时间粒度改为按月统计"])
    assert.deepEqual(original.components[0], chart)
})

test("a preset drops private bounds, but unrelated updates and complete replacements retain them", async () => {
    const updated = await scriptedDraft(source, { ...task, instruction: "改为最近 30 天，缺失留空" }, "operations", () => ({
        operations: [change({ range: "last30", fill: "gap" })],
    }))
    assert.deepEqual(updated.components[0], { ...chart, time: { range: "last30", unit: "week", fill: "gap" } })
    const changes = describeVersionChanges(original, updated)
    assert.deepEqual(changes, ["「趋势」时间范围改为最近 30 天", "「趋势」缺失时段改为留空"])
    assert.doesNotMatch(JSON.stringify(changes), privateValues)
    for (const omit of [false, true]) {
        const renamed = await scriptedDraft(source, { ...task, instruction: "改名" }, "replace", (visible) => {
            assert.doesNotMatch(JSON.stringify(visible), privateValues)
            const copy = visible as typeof original
            const first = copy.components[0]!
            assert.ok(first.type === "chart")
            if (omit) delete first.time
            first.title = "新标题"
            return copy
        })
        assert.deepEqual(renamed.components[0], { ...chart, title: "新标题" })
    }
})

test("new custom ranges require stated calendar dates, including when attaching to an existing query", async () => {
    const execute = async (instruction: string) => {
        const assistant = new WorkspaceAssistant(source, () => ({
            async request(input) {
                const { results } = input as MockContext
                if (!results.length) return toolCall("describe_dataset", { sourceId: id, tableName: "data" })
                if (results.length > 1) return finishDraft(results[1]!.ref)
                return toolCall("propose_workspace", { mode: "create", candidate: {
                    version: 2, title: "统计", queries: [query], components: [chart],
                } })
            },
        }))
        const [block] = await assistant.turn(assistantInput({ datasourceIds: [id], instruction }), turnOptions)
        return block
    }
    const accepted = await execute("2025年2月1日到2025年2月28日，按周统计，缺失补零")
    assert.ok(accepted?.kind === "draft")
    assert.deepEqual(accepted.document.components[0], chart)
    const denied = await execute("按周统计")
    assert.ok(denied?.kind === "question")
    assert.doesNotMatch(denied.text, privateValues)
    const assistant = new WorkspaceAssistant(source, () => ({
        async request() {
            const component = { ...chart, id: "another" }
            return toolCall("propose_workspace", { mode: "operations", presentation: "live",
                candidate: { operations: [{ type: "component.add", component }] } })
        },
    }))
    assert.equal((await assistant.turn(assistantInput(task), turnOptions))[0]?.kind, "question")
})

test("a different time scope is not a duplicate view, and a planned copy can reuse the original custom interval", async () => {
    for (const kind of ["addView", "copy", "changeView"]) {
        const assistant = new WorkspaceAssistant(source, () => ({
            async planEdit(input) {
                assert.doesNotMatch(JSON.stringify(input), privateValues)
                const plan = { kind, targetId: chart.id, ...(kind !== "copy" && { chartType: "bar" }) }
                return toolCall("plan_workspace", { actions: [plan] })
            },
            async request() { throw Error("A view operation should compile locally") },
        }))
        const [block] = await assistant.turn(assistantInput(task), turnOptions)
        assert.ok(block?.kind === "draft")
        const view = block.document.components[kind === "changeView" ? 0 : 1]
        assert.ok(view?.type === "chart")
        assert.deepEqual(view.time, custom)
        assert.deepEqual(block.document.queries, original.queries)
        assert.deepEqual(block.document.components.at(-1), original.components[1])
    }
})

test("a mixed metric and chart addition can reuse a custom range without exposing the dates", async () => {
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit(input) {
            assert.doesNotMatch(JSON.stringify(input), privateValues)
            return toolCall("plan_workspace", { actions: [
                { kind: "addView", targetId: "trend", chartType: "bar" }, { kind: "add", outputs: ["metric"] },
            ] })
        },
        async request(input) {
            assert.doesNotMatch(JSON.stringify(input), privateValues)
            const { results } = input as MockContext
            if (!results.length) return toolCall("describe_workspace", {})
            const source = (results[0]!.data as typeof original).components[0]!
            return toolCall("propose_workspace", { mode: "operations", candidate: { operations: [
                { type: "component.add", component: { ...source, id: "extra", chartType: "bar" } },
                { type: "component.add", component: { type: "metric", id: "value", title: "人数", queryId: "q", field: "total" } },
            ] } })
        },
    }))
    const [block] = await assistant.turn(assistantInput({ ...task, instruction: "趋势再加个柱状图和人数卡" }), turnOptions)
    assert.ok(block?.kind === "draft")
    const added = block.document.components.find((item) => item.id === "extra")
    assert.ok(added?.type === "chart")
    assert.deepEqual(added.time, custom)
    assert.deepEqual(block.document.queries, original.queries)
})

test("time plans cannot switch queries, change formats, or silently widen a retry", () => {
    const after = workspaceV2DocumentSchema.parse({ ...original, components: [
        { ...chart, time: { ...custom, to: "2025-03-01" } }, original.components[1],
    ] })
    assert.deepEqual(describeVersionChanges(original, after), ["「趋势」调整了自定义时间范围"])
    assert.ok(matchesPlan(original, after, { actions: [action] }))
    assert.ok(!matchesPlan(original, after, { actions: [{ ...action, aspect: "presentation" }] }))
    for (const patch of [{ title: "其他" }, { yField: "other" }, { queryId: "other" }, { valueFormat: { format: "plain" } }] as const) {
        const modified = { ...after, components: [{ ...after.components[0]!, ...patch }, after.components[1]!] }
        assert.ok(!matchesPlan(original, modified, { actions: [action] }))
    }
    for (const patch of [{}, { unit: "minute" }, { from: "2025-02-30" }, { range: "today", from: "2025-02-14" }]) {
        const result = prepareWorkspaceEdit(original, { operations: [change(patch)] })
        assert.ok(!result || !workspaceV2DocumentSchema.safeParse(result.document).success)
    }
    const addition = (time: object) => ({ operations: [
        { type: "query.add", query }, { type: "component.add", component: { ...chart, time } },
    ] })
    const scope = additionScope(addition(custom))
    assert.ok(scope)
    assert.ok(matchesAddition(scope, addition(custom)))
    assert.ok(!matchesAddition(scope, addition({ range: "all" })))
})
