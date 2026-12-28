import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { modelDecision } from "../../server/ai/model-decision.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import type { WorkspaceModel } from "../../server/ai/workspace-model.js"
import { assistantInput, fixturePrepareRead, fixtureSchema, turnOptions } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const task = assistantInput({ instruction: "private-instruction", datasourceIds: [sourceId] })
const goalRead = (goal: "answer" | "create") => ({
    toolName: "list_workspace_capabilities",
    input: { delivery: { goal, requirements: [{ id: "t1", requirement: "检查当前能力" }] } },
})
const restart = { toolName: "replan", input: {} }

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

for (const goal of ["answer", "create"] as const) {
    test(`explicit replan after a public read ${goal === "create" ? "preserves the workspace goal" : "reopens the answer goal"}`, async () => {
        let step = 0
        const blocks = await run(async (context, options) => {
            const decision = await modelDecision(context, options, "native")
            if (++step === 1) return decision.calls([goalRead(goal)])
            if (step === 2) return decision.calls([restart])
            assert.equal(step, 3)
            assert.equal(options.declareDelivery, goal === "answer")
            if (goal === "create") assert.partialDeepStrictEqual(context, goalRead(goal).input)
            else assert.ok(!Object.hasOwn(context as object, "delivery"))
            assert.ok(decision.tools.propose_workspace)
            return decision.calls([{ toolName: "finish_turn", input: { blocks: [{ kind: "question", text: "需要哪些信息？" }] } }])
        })
        assert.equal(step, 3)
        assert.partialDeepStrictEqual(blocks, [{ kind: "question", modelText: true }])
    })
}

test("replan after a rejected private batch keeps the goal and reports the newer conflict without payloads", async () => {
    let step = 0
    const blocks = await run(async (context, options) => {
        const decision = await modelDecision(context, options, "native")
        if (++step === 1) return decision.calls([goalRead("answer")])
        if (step === 2) return decision.calls([
            { toolName: "list_datasets", input: {} },
            { toolName: "inspect_field", input: { correction: { current: "private-value" } } },
        ])
        assert.equal(options.allowBatch, false)
        assert.doesNotMatch(decision.prompt, /private-value|private-proposal/)
        if (step === 3) {
            assert.partialDeepStrictEqual(context, { validation: [{ code: "metadata_only", batch: { executed: false } }] })
            return decision.calls([restart])
        }
        if (options.finishMode === "explanation") {
            assert.partialDeepStrictEqual(context, {
                completedChecks: ["list_workspace_capabilities"], failedCheck: { code: "destination", goal: "answer", tool: "propose_workspace" },
            })
            assert.doesNotMatch(decision.prompt, /private-|metadata_only|instruction|batch/)
            return decision.calls([{ toolName: "finish_turn", input: { blocks: [{ kind: "explanation", text: "已选答疑，提交未生效。" }] } }])
        }
        assert.partialDeepStrictEqual(context, goalRead("answer").input)
        assert.ok(!options.declareDelivery && !decision.tools.propose_workspace)
        return decision.calls([{ toolName: "propose_workspace", input: { mode: "create", candidate: { title: "private-proposal" } } }])
    })
    assert.equal(blocks.length, 1)
    assert.partialDeepStrictEqual(blocks[0], { kind: "text", modelText: true, privateContext: true, text: "已选答疑，提交未生效。" })
})
