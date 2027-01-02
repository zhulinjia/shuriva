import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { datasetPageSize } from "../../server/ai/tools/describe-dataset.js"
import type { AssistantResponse } from "../../shared/schemas/assistant-turn.js"
import { assistantInput, assertDraft, fixturePrepareRead, fixtureSchema, toolCall, turnOptions, proposalDocument } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const list = { type: "table", id: "list", queryId: "q", title: "明细" }
const candidate = { version: 3, title: "核对", components: [list],
    queries: [{ id: "q", datasourceId: sourceId, sql: "SELECT id FROM example" }] }
const invalid = toolCall("propose_workspace", { create: proposalDocument({
    ...candidate, components: [{ ...list, controls: [{ field: "absent", operator: "eq" }] }],
}) })
const blocked = { status: "needs_input", reason: "没有可核对的分类字段", suggestion: "请指定分类字段" }
const pending = { id: "b", requirement: "分类", ...blocked }
const plan = toolCall("update_task_progress", { items: [{ id: "a", requirement: "明细", status: "in_progress" }, pending] })
const draft = toolCall("propose_workspace", { create: proposalDocument(candidate), taskProgress: { items: [pending] } })

type Prompt = {
    results?: { ref: string; tool: string; data: { deferred?: boolean; columns?: { name: string }[] } }[]
    recovery?: { tool: string; nearLimit?: boolean }
    taskProgress?: unknown
}

async function recover(pageCount: number, modelRequests: number, recall = false, invalidBatch?: "repeated" | "unavailable") {
    const columns = Array.from({ length: pageCount * datasetPageSize }, (_, i) => ({
        name: i ? "field" + i : "id", type: "INTEGER", comment: "元".repeat(350),
    }))
    const reads = Array.from({ length: pageCount }, (_, i) =>
        toolCall("describe_dataset", { sourceId, tableName: "example", cursor: i * datasetPageSize }))
    const steps = [...reads, invalid, invalid, invalid]
    const pages = new Map<string, unknown>()
    const phases: string[] = []
    const prompts: Prompt[] = []
    const explanations: Prompt[] = []
    const toolsRun: string[] = []
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id: sourceId, name: "示例", engine: "sqlite" }),
        describe: async () => fixtureSchema({ tables: [{ name: "example", columns }], warnings: [] }),
        prepareRead: fixturePrepareRead, isScopeCurrent: () => true,
    }, () => ({
        async request(raw, { beforeSend, tools }) {
            beforeSend(Buffer.byteLength(JSON.stringify(raw)))
            const prompt = raw as Prompt
            for (const page of prompt.results ?? []) {
                if (page.tool === "describe_dataset" && !page.data.deferred) pages.set(page.ref, page)
            }
            if (steps.length) return steps.shift()
            if (!prompt.recovery) {
                explanations.push(prompt)
                return { kind: "finish", blocks: [{ kind: "explanation", text: "无法交付。" }] }
            }
            prompts.push(prompt)
            assert.equal(prompt.recovery.tool, "propose_workspace")
            assert.ok(!("phase" in prompt.recovery))
            assert.ok(tools.propose_workspace && tools.update_task_progress)
            if (recall && tools.recall_results && prompt.taskProgress && !phases.includes("recall")) {
                const page = prompt.results?.find(item => item.tool === "describe_dataset")
                assert.ok(page?.data.deferred)
                phases.push("recall")
                return toolCall("recall_results", { refs: [page.ref] })
            }
            const report = !prompt.taskProgress && !prompt.recovery.nearLimit
            phases.push(report ? "plan" : "deliver")
            if (invalidBatch === "unavailable" && prompts.length === 2) return toolCall("unavailable", {})
            if (invalidBatch === "repeated" || invalidBatch && prompts.length === 1) return { kind: "metadata", calls: [plan, draft] }
            return report ? plan : draft
        },
    }), { limits: { ...defaultAssistantLimits, modelRequests } })
    let feedback: AssistantResponse["feedback"]
    const input = assistantInput({ datasourceIds: [sourceId], instruction: "创建明细并显示分类" })
    const blocks = await assistant.turn(input, { ...turnOptions, onFeedback(value) { feedback = value },
        onToolEvent(event) { toolsRun.push(event.tool) } })
    return { blocks, phases, prompts, explanations, toolsRun, report: feedback?.taskProgress, pageBytes: Buffer.byteLength(JSON.stringify([...pages.values()])) }
}

test("a repeated invalid batch in recovery shares the turn stall threshold and never executes", async () => {
    const result = await recover(1, 12, false, "repeated")
    assert.deepEqual(result.phases, Array(defaultAssistantLimits.stallLimit + 1).fill("plan"))
    assert.ok(!result.blocks.some(block => block.kind === "draft"))
    assert.ok(!result.toolsRun.includes("update_task_progress"))
    for (const prompt of result.prompts.slice(1)) {
        assert.partialDeepStrictEqual(prompt, { validation: [{ code: "metadata_only", batch: { executed: false } }] })
    }
    assert.equal(result.explanations.length, 1)
    assert.partialDeepStrictEqual(result.explanations[0], { stopped: "no_progress",
        failedCheck: { tool: "propose_workspace", code: "control_field", stage: "binding", cached: true },
        latestFailure: { code: "metadata_only", batch: { attempts: result.phases.length, executed: false } },
        submissions: [{ tool: "propose_workspace", executed: 1, failed: 1, cachedFailures: 2 }],
        outcome: { draftGenerated: false, delivered: false, saved: false } })
    assert.doesNotMatch(JSON.stringify(result.explanations), /absent|SELECT id|field1|example/)
})

test("C24 a new unavailable call after a bad recovery batch can still be corrected", async () => {
    const result = await recover(1, 12, false, "unavailable")
    assert.deepEqual(result.phases, ["plan", "plan", "plan", "deliver"])
    assert.partialDeepStrictEqual(result.prompts[2], { validation: [{ code: "unavailable_tool" }] })
    assert.deepEqual(result.explanations, [])
    assert.equal(assertDraft(result.blocks).title, candidate.title)
})

test("recovery keeps earlier field pages deferred when their combined size exceeds the prompt limit", async () => {
    const result = await recover(3, 9)
    assert.ok(result.pageBytes > defaultAssistantLimits.promptKiB * 1024)
    assert.deepEqual(result.phases, ["plan", "deliver"])
    for (const prompt of result.prompts) assert.ok(prompt.results?.some(page => page.data.deferred))
    assert.equal(assertDraft(result.blocks).title, candidate.title)
    assert.deepEqual(result.report?.items, [pending])
})

test("a recovery can use the remaining decision on a draft without reserving another review", async () => {
    const result = await recover(1, 5)
    assert.deepEqual(result.phases, ["deliver"])
    assert.equal(assertDraft(result.blocks).title, candidate.title)
    assert.deepEqual(result.report?.items, [pending])
    assert.equal(result.report?.interrupted, undefined)
})

test("deferred pages never displace the final draft", async () => {
    const result = await recover(3, 7, true)
    assert.deepEqual(result.phases, ["deliver"])
    assert.equal(assertDraft(result.blocks).title, candidate.title)
    assert.equal(result.report?.items[0]?.status, "needs_input")
})

test("recovery can recall a deferred field page before submitting without running a second lookup", async () => {
    const result = await recover(3, 10, true)
    assert.deepEqual(result.phases, ["plan", "recall", "deliver"])
    const page = result.prompts.at(-1)?.results?.find(item => item.tool === "describe_dataset")
    assert.equal(page?.data.columns?.[0]?.name, "id")
    assert.equal(result.toolsRun.filter(tool => tool === "describe_dataset").length, 3)
    assert.equal(assertDraft(result.blocks).title, candidate.title)
    assert.deepEqual(result.report?.items, [pending])
})
