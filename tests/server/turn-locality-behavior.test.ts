import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { modelDecision } from "../../server/ai/model-decision.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import type { WorkspaceModel } from "../../server/ai/workspace-model.js"
import { assistantInput, fixturePrepareRead, fixtureSchema, turnOptions } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const task = assistantInput({ instruction: "private-instruction", datasourceIds: [sourceId] })
const goalRead = () => ({
    toolName: "list_workspace_capabilities",
    input: {},
})

async function run(request: WorkspaceModel["request"]) {
    const traces: unknown[] = []
    const executed: string[] = []
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id: sourceId, name: "示例", engine: "sqlite" }),
        describe: async () => fixtureSchema({ warnings: [], tables: [{ name: "sample", columns: [{ name: "id", type: "INTEGER" }] }] }),
        prepareRead: fixturePrepareRead, isScopeCurrent: () => true,
    }, () => ({ request }))
    const blocks = await assistant.turn(task, {
        ...turnOptions, record(event) { traces.push(event) }, onToolEvent(event) { executed.push(event.tool) },
    })
    assert.deepEqual(executed, ["list_workspace_capabilities"])
    assert.doesNotMatch(JSON.stringify(traces), /private-/)
    return blocks
}

test("a public read retains authorized capabilities", async () => {
    let step = 0
    const blocks = await run(async (context, options) => {
        const decision = await modelDecision(context, options, "native")
        if (++step === 1) return decision.calls([goalRead()])
        assert.equal(step, 2)
        assert.ok(!("delivery" in (context as object)))
        assert.ok(decision.tools.propose_workspace)
        return decision.calls([{ toolName: "finish_turn", input: { blocks: [{ kind: "question", text: "需要哪些信息？" }] } }])
    })
    assert.equal(step, 2)
    assert.partialDeepStrictEqual(blocks, [{ kind: "question", modelText: true }])
})

test("a rejected private batch retains authorized tools without exposing payloads", async () => {
    let step = 0
    const blocks = await run(async (context, options) => {
        const decision = await modelDecision(context, options, "native")
        if (++step === 1) return decision.calls([goalRead()])
        if (step === 2) return decision.calls([
            { toolName: "list_datasets", input: {} },
            { toolName: "inspect_field", input: { correction: { current: "private-value" } } },
        ])
        assert.equal(options.allowBatch, false)
        assert.doesNotMatch(decision.prompt, /private-value|private-proposal/)
        if (step === 3) {
            assert.partialDeepStrictEqual(context, { validation: [{ code: "metadata_only", batch: { executed: false } }] })
            assert.ok(!decision.tools.replan)
        }
        assert.equal(step, 3)
        assert.ok(decision.tools.propose_workspace)
        return decision.calls([{ toolName: "finish_turn", input: { blocks: [{ kind: "explanation", text: "提交未生效。" }] } }])
    })
    assert.equal(blocks.length, 1)
    assert.partialDeepStrictEqual(blocks[0], { kind: "text", modelText: true, privateContext: true, text: "提交未生效。" })
})
