import assert from "node:assert/strict"
import test from "node:test"
import { z } from "zod"
import { modelDecision } from "../../server/ai/model-decision.js"
import { asSchema } from "ai"
import { randomUUID } from "node:crypto"
import { WorkspaceTools } from "../../server/ai/workspace-tools.js"
import { proposalTools } from "../../server/ai/tools/planning.js"
import { taskReportSchema } from "../../shared/schemas/task-progress.js"
import { assertDraft, readProposal, scriptedReads, toolCall } from "../fixtures/assistant-input.js"

const options = { allowFinish: true, allowBatch: true,
    tools: { describe_dataset: { inputSchema: z.strictObject({}), description: "目录" } } }

test("catalog prefixes are stable across instructions and exclude retired acceptance metadata", async () => {
    const tools = { ...options.tools, list_datasets: options.tools.describe_dataset,
        update_task_progress: options.tools.describe_dataset }
    for (const protocol of ["catalog", "structured"] as const) {
        const contexts = ["a", "b"].map(instruction => ({ instruction, toolCatalog: ["fake"], finish: "fake" }))
        const [a, b] = await Promise.all(contexts.map(ctx => modelDecision(ctx, { ...options, tools }, protocol)))
        assert.ok(a && b)
        assert.equal(a.prompt.split('"instruction"')[0], b.prompt.split('"instruction"')[0])
        const clean = await modelDecision({ instruction: "a" }, { ...options, tools }, protocol)
        assert.equal(a.catalogBytes, clean.catalogBytes)
        assert.equal(a.prompt, clean.prompt)
        assert.ok(a.prompt.startsWith('{"toolCatalog":['))
        const { toolCatalog, finish } = JSON.parse(a.prompt)
        assert.notEqual(finish, "fake")
        for (const tool of toolCatalog) {
            assert.equal(tool.parameters.properties.delivery, undefined)
            assert.equal(tool.parameters.properties.targets, undefined)
        }
    }
})

test("all model protocols expose the same submission contract without independent business review", async () => {
    const registry = new WorkspaceTools({ signal: new AbortController().signal, sources: [], getDataset: () => undefined,
        propose: () => assert.fail("catalog inspection must not propose") })
    const tools = await proposalTools(registry.forStep())
    for (const protocol of ["native", "catalog", "structured"] as const) {
        const decision = await modelDecision({ instruction: "创建记录表" }, { ...options, tools }, protocol)
        const catalog = protocol === "native" ? await Promise.all(Object.entries(decision.tools).map(async ([name, tool]) =>
            ({ name, parameters: await asSchema(tool.inputSchema).jsonSchema }))) : JSON.parse(decision.prompt).toolCatalog
        assert.ok(catalog.length)
        for (const { name, parameters } of catalog) {
            assert.notEqual(name, "review_delivery")
            assert.equal(parameters.properties?.delivery, undefined)
            assert.equal(parameters.properties?.targets, undefined)
            if (name === "propose_workspace") {
                assert.ok(parameters.properties.create && parameters.properties.allOrNothing && !parameters.properties.mode)
                assert.ok(!parameters.required?.includes("allOrNothing"))
            }
        }
    }
})

const sourceId = randomUUID()
const inspect = toolCall("describe_dataset", { sourceId, tableName: "events" })
const draft = readProposal(sourceId, "SELECT id FROM events", [{ id: "list", type: "table", title: "记录", queryId: "q" }])
const legacy = { goal: "create", requirements: [{ requirement: "展示记录" }] }

for (const [field, value] of Object.entries({
    delivery: legacy, targets: [{ taskId: "t1", componentId: "list", kind: "component" }],
    stage: { groups: [["t1"]], index: 0 },
})) test("legacy " + field + " is rejected before preparation and a fresh proposal remains possible", async () => {
    const bad = toolCall("propose_workspace", { ...draft.args, [field]: value })
    const task = scriptedReads(sourceId, [inspect, bad, draft])
    const result = assertDraft(await task.run())
    assert.equal(result.components[0]?.id, "list")
    assert.ok((task.requests[2] as { validation?: unknown[] }).validation?.length)
    assert.equal(task.prepared.length, 1)
    assert.ok(task.contracts.every(tools => !tools.includes("review_delivery")))
})

test("a model may list outstanding work but cannot self-certify completion or submit evidence", () => {
    const item = { id: "t1", requirement: "确认字段", status: "pending" }
    assert.ok(taskReportSchema.safeParse({ items: [item] }).success)
    for (const extra of [{ status: "completed" }, { evidence: ["r1"] }, { componentIds: ["list"] }])
        assert.equal(taskReportSchema.safeParse({ items: [{ ...item, ...extra }] }).success, false)
})