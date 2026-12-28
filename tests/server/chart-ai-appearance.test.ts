import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { matchesPlan } from "../../server/ai/edit-result.js"
import { prepareWorkspaceEdit } from "../../server/workspaces/editing/workspace-edit.js"
import { describeVersionChanges } from "../../server/workspaces/version-changes.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { fixturePrepareRead, fixtureSchema } from "../fixtures/assistant-input.js"
import { assistantInput, scriptedDraft, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"

const id = randomUUID()
const source = {
    getPublic: () => ({ id, name: "test", engine: "sqlite" as const }),
    isScopeCurrent: () => true,
    prepareRead: fixturePrepareRead,
    describe: async () => fixtureSchema({
        warnings: [],
        tables: [{ name: "data", columns: [{ name: "step", type: "INTEGER" }, { name: "users", type: "INTEGER" }] }],
    }),
}
const appearance = {
    legend: true, grid: true, labels: true, smooth: true, height: 300, palette: "ocean",
    xTitle: "private-x", yTitle: "private-y", unit: "private-unit",
}
const chart = { id: "trend", title: "分析", type: "chart", chartType: "line", queryId: "q", xField: "step", yField: "users",
    valueFormat: { format: "number", precision: 1 } }
const original = workspaceDocumentSchema.parse({
    version: 2, title: "图表", queries: [{
        id: "q",
        datasourceId: id,
        table: "data",
        fields: ["step", "users"],
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT step, users FROM data",
    }],
    components: [{ ...chart, appearance }, { type: "table", title: "详情", queryId: "q", id: "table" }],
})
const task = { datasourceIds: [id], current: original, instruction: "改暖色，关闭网格，清除横轴标题" }
const action = { kind: "update", aspect: "appearance", targetId: "trend" } as const
const patch = (appearance: unknown, componentId = "trend") => ({
    operations: [{ type: "component.update", componentId, changes: { appearance } }],
})

test("partial appearance patches keep other styling, numeric formats, queries and hidden captions", async () => {
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit(input) {
            assert.doesNotMatch(JSON.stringify(input), /private-/)
            return toolCall("plan_workspace", { actions: [action] })
        },
        async request(input) {
            assert.doesNotMatch(JSON.stringify(input), /private-/)
            const { results } = input as MockContext
            if (!results.length) return toolCall("describe_workspace", {})
            assert.match(JSON.stringify(results), /"palette":"ocean"/)
            return toolCall("propose_workspace", { mode: "operations", candidate: patch({ palette: "warm", grid: false, xTitle: null }) })
        },
    }))
    const [block] = await assistant.turn(assistantInput(task), turnOptions)
    assert.ok(block?.kind === "draft")
    const { xTitle: _x, ...rest } = appearance
    assert.deepEqual(block.document, { ...original, components: [
        { ...chart, appearance: { ...rest, grid: false, palette: "warm" } }, original.components[1],
    ] })
    assert.deepEqual(describeVersionChanges(original, block.document), ["「分析」调整了网格线、配色、横轴标题"])
    assert.deepEqual(original.components[0], { ...chart, appearance })
})

test("whole-document replacements and a second view retain saved captions without exposing them", async () => {
    const replaced = await scriptedDraft(source, task, "replace", (visible) => {
        assert.doesNotMatch(JSON.stringify(visible), /private-/)
        const copy = visible as typeof original
        const item = copy.components[0]!
        assert.ok(item.type === "chart")
        item.appearance = { labels: false, height: 600 }
        return { ...copy,queries:copy.queries.map(({id})=>({id})) }
    })
    assert.deepEqual(replaced.components[0], { ...chart, appearance: { ...appearance, labels: false, height: 600 } })
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit(input) {
            assert.doesNotMatch(JSON.stringify(input), /private-/)
            return toolCall("plan_workspace", { actions: [
                { kind: "addView", targetId: "trend", chartType: "area" }, { kind: "remove", targetId: "table" },
            ] })
        },
        async request(input) {
            assert.doesNotMatch(JSON.stringify(input), /private-/)
            const { results } = input as MockContext
            if (!results.length) return toolCall("describe_workspace", {})
            const component = (results[0]!.data as typeof original).components[0]!
            return toolCall("propose_workspace", { mode: "operations", candidate: { operations: [
                { type: "component.add", component: { ...component, id: "second", chartType: "area" } },
                { type: "component.remove", componentId: "table" },
            ] } })
        },
    }))
    const [block] = await assistant.turn(assistantInput({ ...task, instruction: "加面积图，删除表格" }), turnOptions)
    assert.ok(block?.kind === "draft")
    assert.deepEqual(block.document.components[1], { ...chart, id: "second", chartType: "area", appearance })
})

test("appearance changes reject invalid styles and cannot modify bindings, numbers or other components", () => {
    for (const bad of [{}, { smooth: 1 }, { height: 179 }, { height: 601 }, { height: 200.5 }, { palette: "custom" },
        { unit: "u".repeat(17) }, { xTitle: "x".repeat(41) }, { yTitle: " " }, { css: "color:red" }]) {
        assert.equal(prepareWorkspaceEdit(original, patch(bad)), undefined)
    }
    assert.equal(prepareWorkspaceEdit(original, patch({ grid: false }, "table")), undefined)
    const reset = prepareWorkspaceEdit(original, patch(null))
    assert.ok(reset)
    assert.deepEqual(reset.document.components[0], chart)
    assert.ok(matchesPlan(original, reset.document, { actions: [action] }))
    assert.doesNotMatch(JSON.stringify(describeVersionChanges(original, reset.document)), /private-/)
    for (const extra of [{ title: "新标题" }, { valueFormat: { format: "plain" } }, { chartType: "area" }]) {
        const next = workspaceDocumentSchema.parse({ ...original, components: [{ ...chart, ...extra }, original.components[1]] })
        assert.ok(!matchesPlan(original, next, { actions: [action] }))
    }
})
