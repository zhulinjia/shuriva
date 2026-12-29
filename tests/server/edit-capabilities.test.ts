import assert from "node:assert/strict"
import test from "node:test"
import { compileViewPlan } from "../../server/workspaces/editing/view-plan.js"
import { WorkspaceTools } from "../../server/ai/workspace-tools.js"
import { displayCapabilities } from "../../server/ai/tools/display-capabilities.js"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { TurnBudget } from "../../server/ai/model-budget.js"
import { defaultAnomalyMultiplier } from "../../shared/schemas/workspace-blocks/chart.js"
import { queryDatasetInputSchema } from "../../server/ai/schemas/workspace-tool-input.js"
import { workspaceOperationsSchema } from "../../server/workspaces/editing/schemas/operations.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { workspaceAggregateFunctions, workspaceFilterOperators } from "../../shared/schemas/workspace-query.js"
import { allowsPatch, availableEdits, editCatalog, supportsEdit, workspaceBlockCapabilities } from "../../shared/schemas/workspace-blocks/capabilities.js"

test("discovery does not grant source access, editing or query execution", () => {
    const tools = new WorkspaceTools({ sources: [], getDataset: () => undefined, signal: new AbortController().signal })
    assert.deepEqual(Object.keys(tools.tools), ["list_workspace_capabilities"])
    const result = tools.run("list_workspace_capabilities", {})
    assert.ok(result.ok)
    const data = result.data as { capabilities: { query?: unknown; component: object; action: unknown[]; interaction: object } }
    const { capabilities } = data
    assert.ok(!("versions" in data))
    assert.ok(!("minimumDocumentVersion" in capabilities.interaction))
    assert.equal(capabilities.query, undefined)
    assert.deepEqual(capabilities.action, [])
    assert.deepEqual(Object.keys(capabilities.component).sort(), ["chart", "count", "detail", "metric", "placeholder", "table"])
    assert.deepEqual(capabilities.component, workspaceBlockCapabilities)
    assert.doesNotMatch(JSON.stringify(capabilities), /valueFormat|xFormat|displayRule|formatField/)
    const restricted = tools.run("list_workspace_capabilities", { sourceId: "1b1c7570-2eb4-4a92-b074-a26e350c8887" })
    assert.ok(!restricted.ok && restricted.code === "scope_restricted")
})

test("inventory distinguishes bound query operations, display edits and unsupported instructions", () => {
    assert.deepEqual(workspaceAggregateFunctions, ["sum", "avg", "count", "countDistinct", "min", "max"])
    assert.deepEqual(workspaceFilterOperators, ["eq", "ne", "gt", "gte", "lt", "lte", "contains"])
    const valid = { sourceId: "1b1c7570-2eb4-4a92-b074-a26e350c8887", tableName: "members", mode: "rows", fields: ["name"] }
    assert.ok(queryDatasetInputSchema.safeParse(valid).success)
    assert.equal(queryDatasetInputSchema.safeParse({ ...valid, sql: "SELECT 1" }).success, false)
    const edit = (type: string, changes: object) =>
        workspaceOperationsSchema.safeParse({ operations: [{ type, componentId: "series", changes }] }).success
    assert.ok(edit("component.update", { chartType: "bar" }))
    assert.ok(edit("component.update", { chartType: "pie" }))
    assert.ok(!edit("component.update", { chartType: "radar" }))
    assert.ok(!edit("component.update", { queryId: "other" }))
    assert.ok(!edit("component.restore", { revision: 1 }))
})

test("A28 on-demand script capabilities omit retired built-ins and never inspect the selected source or grant a capability", () => {
    const tool = "list_workspace_capabilities"
    const sourceId = "1b1c7570-2eb4-4a92-b074-a26e350c8887"
    const options = {
        sources: [{ id: sourceId, tables: [{ name: "private_table", description: "private-hint" }] }],
        getDataset: () => assert.fail("a display sample must not read any dataset"),
        recordAction: () => assert.fail("a display sample must not certify any action"),
        signal: new AbortController().signal,
    }
    const tools = new WorkspaceTools(options)
    const before = Object.keys(tools.tools)
    const overview = tools.run(tool, {})
    assert.ok(overview.ok)
    assert.doesNotMatch(JSON.stringify(overview.data), /固定合成示例/)
    const result = tools.run(tool, { category: "display", sourceId })
    assert.ok(result.ok)
    const { capabilities: { display } } = result.data as { capabilities: { display: ReturnType<typeof displayCapabilities> } }
    assert.doesNotMatch(JSON.stringify(display), /datetimeMinute|maskedPhone|formatField|displayRule/)
    assert.ok(display.source && display.inspection)
    assert.ok(display.chart.anomalyMultiplier?.includes(String(defaultAnomalyMultiplier)))
    assert.deepEqual(Object.keys(tools.tools), before)
    assert.doesNotMatch(JSON.stringify(result), /private_|private-hint|1b1c7570/)
    assert.deepEqual(tools.run(tool, { category: "display" }), result)
    assert.equal(tools.run(tool, { category: "display", value: "private_value" }).ok, false)
    const restricted = tools.run(tool, { category: "display", sourceId: "11111111-1111-4444-8888-000000000000" })
    assert.ok(!restricted.ok && restricted.code === "scope_restricted")
    const bytes = Buffer.byteLength(JSON.stringify(result))
    const budget = new TurnBudget({ ...defaultAssistantLimits, toolOutputBytes: bytes - 1 })
    const limited = new WorkspaceTools({ ...options, budget }).run(tool, { category: "display" })
    assert.ok(!limited.ok && limited.code === "output_limit")
})

test("editor discovery and enforcement use the same registry without granting a data tool", () => {
    const tools = new WorkspaceTools({ sources: [], getDataset: () => undefined, signal: new AbortController().signal })
    const result = tools.run("list_workspace_capabilities", { category: "edit" })
    assert.ok(result.ok)
    assert.deepEqual(result.data, { capabilities: { edit: editCatalog } })
    assert.deepEqual(Object.keys(editCatalog.blocks).sort(), Object.keys(workspaceBlockCapabilities).sort())
    const chart = { id: "c", type: "chart", title: "图表", queryId: "q", chartType: "line", xField: "x", yField: "y" } as const
    const detail = { type: "detail", id: "d", title: "详情", queryId: "q", rowFrom: { componentId: "t", keyField: "id" } } as const
    const doc = { version: 2, title: "列表", description: "", components: [detail], queries: [] } as WorkspaceDocument
    assert.equal(compileViewPlan(doc, { actions: [{ kind: "update", targetId: "d", aspect: "query" }] }), undefined)
    assert.equal(compileViewPlan(doc, { actions: [{ kind: "remove", targetId: "d" }] }), undefined)
    assert.equal(compileViewPlan(doc, { actions: [{ kind: "move", targetId: "d" }] })?.kind, "question")
    assert.equal(compileViewPlan(doc, { actions: [{ kind: "layout", targetIds: ["d"] }] })?.kind, "question")
    assert.ok(supportsEdit(chart, "addView"))
    assert.ok(!allowsPatch(chart, { queryId: "q2" }))
    assert.ok(!allowsPatch(detail, { chartType: "line" }))
    assert.deepEqual(availableEdits([chart, detail]).d, ["rename", "remove", "sections"])
    assert.ok(!supportsEdit(detail, "pageFilters"))
    assert.ok(!supportsEdit(detail, "panel"))
    assert.ok(!supportsEdit(detail, "resize"))
    assert.deepEqual(Object.keys(tools.tools), ["list_workspace_capabilities"])
})
