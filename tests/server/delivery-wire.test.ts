import assert from "node:assert/strict"
import test from "node:test"
import { z } from "zod"
import { modelDecision } from "../../server/ai/model-decision.js"
import { asSchema } from "ai"
import { withDeliveryTargets } from "../../server/ai/tools/planning.js"
import { acceptDeclaration, acceptTargets, checkDestination } from "../../server/ai/delivery-goal.js"
import { WorkspaceTools } from "../../server/ai/workspace-tools.js"
import { deliverySchema } from "../../server/ai/schemas/delivery.js"
import { rejectionFeedback } from "../../server/ai/validation-feedback.js"
import { taskEvidenceKindSchema, taskEvidenceRoleSchema } from "../../shared/schemas/task-progress.js"
import type { Turn } from "../../server/ai/turn-state.js"

const delivery = { goal: "create", requirements: [{ requirement: "列表" }] }
const options = { allowFinish: true, declareDelivery: true, allowBatch: true,
    tools: { describe_dataset: { inputSchema: z.strictObject({}), description: "目录" } } }
const toolName = "describe_dataset"

function rejected(attempt: () => unknown) {
    try {
        attempt()
    } catch (error) {
        const feedback = rejectionFeedback(error)
        assert.ok(feedback?.[0])
        assert.doesNotMatch(JSON.stringify(feedback), /private-/)
        return feedback[0]
    }
    assert.fail("expected invalid delivery metadata")
}

test("proposal corrections name mode and allow only the intersection of this goal and the active scope", () => {
    const setup = { signal: new AbortController().signal, sources: [], getDataset: () => undefined,
        propose: () => [], describeWorkspace: () => ({}) }
    const tool = "propose_workspace"
    for (const [target, componentOnly, goal, choices] of [
        ["new", false, "create", ["create"]],
        ["edit", false, "create", ["create"]],
        ["edit", false, "edit", ["operations", "replace"]],
        ["insert", false, "edit", ["operations"]],
        ["edit", true, "edit", ["operations"]],
        ["count", false, "edit", ["count"]],
        ["count", false, "create", []],
    ] as const) {
        const tools = new WorkspaceTools({ ...setup, target, componentOnly })
        const turn = { delivery: { ...delivery, goal }, tools } as Turn
        const check = (args: object) => checkDestination(turn, { tool, kind: "call", args: { ...args } })
        for (const mode of choices) check({ mode })
        const invalid = rejected(() => check({ mode: "private-mode" }))
        assert.partialDeepStrictEqual(invalid, { tool, path: ["mode"], code: "invalid_value", stage: "contract",
            constraint: { expected: "string" } })
        assert.deepEqual(invalid.constraint?.choices, choices)
        assert.deepEqual(rejected(() => check({})), { ...invalid, code: "invalid_type" })
        assert.deepEqual(rejected(() => check({ mode: goal === "edit" ? "create" : "operations" })),
            { ...invalid, code: "destination" })
        assert.match(invalid.reason, /不能通过 replan 切换/)
        assert.equal(turn.delivery?.goal, goal)
    }
})

test("a different delivery goal cannot be smuggled through a replan declaration", () => {
    const turn = { delivery } as Turn
    const invalid = rejected(() => acceptDeclaration(turn, { kind: "call", tool: "replan",
        args: { delivery: { goal: "edit", requirements: [{ requirement: "private-requirement" }] } } }))
    assert.partialDeepStrictEqual(invalid, { path: ["delivery", "goal"], code: "destination", constraint: { choices: ["create"] } })
    assert.match(invalid.reason, /replan.*不能更换目标/)
    assert.deepEqual(turn.delivery, delivery)
    assert.deepEqual(rejected(() => checkDestination(turn, { kind: "call", tool: "propose_workspace", args: {} }))
        .constraint?.choices, ["create"])
})

test("target diagnostics distinguish the proof kind from the presentation role without exposing submitted values", () => {
    const turn = { context: {}, delivery } as Turn
    const target = { taskId: "t1", kind: "column", componentId: "private-component", field: "private-field" }
    for (const tool of ["plan_workspace", "propose_workspace"]) {
        const issue = (patch: object) => rejected(() => acceptTargets(turn, {
            kind: "call", tool, args: { targets: [target, { ...target, ...patch }] },
        }, 2))
        const role = issue({ role: "private-role" })
        assert.partialDeepStrictEqual(role, { tool, callIndex: 2, code: "invalid_value", stage: "contract",
            path: ["targets", 1, "role"], constraint: { choices: taskEvidenceRoleSchema.options } })
        assert.match(role.reason, /普通表格.*省略 role.*recordView.*图表/)
        const kind = issue({ kind: "private-kind" })
        assert.partialDeepStrictEqual(kind, { tool, path: ["targets", 1, "kind"], constraint: { choices: taskEvidenceKindSchema.options } })
        assert.match(kind.reason, /proof.*操作名/)
        assert.partialDeepStrictEqual(issue({ taskId: "private-task" }), { tool, code: "invalid_reference", path: ["targets", 1, "taskId"] })
        assert.deepEqual(issue({ "private-key": "private-value" }).path, ["targets", 1])
        assert.equal(turn.targets, undefined)
    }
})

test("first and later delivery errors identify the same declared options across provider protocols", async () => {
    const broken = { ...delivery, requirements: [
        { requirement: "private-item", proof: "column" }, { requirement: "private-next", proof: "private-proof" },
    ] }
    const args = { delivery: broken }
    const call = { kind: "call" as const, tool: toolName, args }
    const turn = { context: {}, delivery } as Turn
    const issue = rejected(() => acceptDeclaration(turn, call))
    assert.partialDeepStrictEqual(issue, { tool: toolName, path: ["delivery", "requirements", 1, "proof"], code: "invalid_value",
        constraint: { choices: taskEvidenceKindSchema.options } })
    assert.equal(rejected(() => acceptDeclaration(turn, { ...call, tool: "private-tool" })).tool, undefined)
    const native = await modelDecision({}, options, "native")
    const catalog = await modelDecision({}, options, "catalog")
    const structured = await modelDecision({}, options, "structured")
    assert.deepEqual(rejected(() => native.calls([{ toolName, input: args }])), issue)
    assert.deepEqual(rejected(() => catalog.calls([{ toolName: "assistant_step", input: call }])), issue)
    assert.deepEqual(rejected(() => structured.structured({ kind: "call", tool: toolName, argsJson: JSON.stringify(args) })), issue)
    const first = { toolName, input: { delivery } }
    const second = (input: object) => rejected(() => native.calls([first, { toolName, input }]))
    assert.deepEqual(second(args), { ...issue, callIndex: 1 })
    assert.match(second({}).reason, /delivery.goal.*requirements.*proof/)
    assert.partialDeepStrictEqual(second({ delivery: { ...delivery, goal: "private-goal" } }), {
        path: ["delivery", "goal"], constraint: { choices: deliverySchema.shape.goal.options },
    })
    assert.deepEqual(second({ delivery: { ...delivery, "private-key": "private-value" } }).path, ["delivery"])
    assert.partialDeepStrictEqual(second({ delivery: { ...delivery, goal: "query" } }),
        { code: "destination", tool: toolName, path: ["delivery"], callIndex: 1 })
})

test("a complete replacement cannot inherit a color instruction by reusing the previous output alias", () => {
    const turn = { context: {}, delivery } as Turn
    acceptTargets(turn, { kind: "call", tool: "propose_workspace", args: { mode: "create",
        targets: [{ taskId: "t1", kind: "dictionary", componentId: "a", colors: "none", field: "phase" }] } })
    acceptTargets(turn, { kind: "call", tool: "repair_proposal", args: {} })
    assert.equal(turn.dictionaryTargets?.[0]?.colors, "none")
    acceptTargets(turn, { kind: "call", tool: "propose_workspace", args: { mode: "create" } })
    assert.equal(turn.dictionaryTargets, undefined)
    assert.equal(turn.targets?.[0]?.colors, "none")
})

test("catalog prefixes are stable across instructions and metadata, with delivery prose sent only once", async () => {
    const tools = { ...options.tools, another: options.tools.describe_dataset }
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
        const [full, brief] = toolCatalog.map((t: { parameters: { properties: unknown } }) => t.parameters.properties)
        assert.ok(JSON.stringify(full).length > JSON.stringify(brief).length)
        assert.deepEqual(JSON.parse(JSON.stringify(full, (k, v) => k === "description" ? undefined : v)), brief)
    }
})

test("the workspace decision offers targets consistently without changing the registry or unrelated tools", async () => {
    const tool = options.tools.describe_dataset
    const original = { ...options.tools, propose_workspace: tool, plan_workspace: tool }
    const offered = await withDeliveryTargets(original)
    assert.ok(!(await asSchema(original.propose_workspace.inputSchema).jsonSchema).properties?.targets)
    for (const protocol of ["native", "catalog", "structured"] as const) {
        const decision = await modelDecision({}, { ...options, tools: offered }, protocol)
        for (const name of Object.keys(original)) {
            const schema = protocol === "native" ? await asSchema(decision.tools[name]!.inputSchema).jsonSchema :
                JSON.parse(decision.prompt).toolCatalog.find((t: { name: string }) => t.name === name).parameters
            assert.equal(!!schema.properties.targets, name !== toolName)
            assert.ok(schema.required.includes("delivery"))
        }
    }
})

test("the first tool decision must declare an outcome on all provider protocols", async () => {
    const native = await modelDecision({}, options, "native")
    assert.throws(() => native.calls([{ toolName, input: {} }]))
    assert.throws(() => native.calls([{ toolName, input: {} }, { toolName, input: { delivery } }]))
    assert.throws(() => native.calls([{ toolName, input: { delivery: { ...delivery, requirements: ["明细", "筛选"] } } }]))
    assert.throws(() => native.calls([{ toolName, input: { delivery: { ...delivery, requirements: ["列表"], proofs: ["component"] } } }]))
    assert.throws(() => native.calls([{ toolName, input: { delivery: { ...delivery, requirements: [
        { id: "p", requirement: "甲", proof: "control" }, { id: "p", requirement: "乙", proof: "component" },
    ] } } }]))
    assert.throws(() => native.calls([{ toolName, input: { delivery: { ...delivery, requirements: [
        { requirement: "甲", proof: "control" }, { requirement: "乙" },
    ] } } }]))
    assert.throws(() => native.calls([{ toolName, input: { delivery } },
        { toolName, input: { delivery: { ...delivery, goal: "query" } } }]))
    assert.equal(native.calls([{ toolName, input: { delivery } }]).kind, "call")
    const catalog = await modelDecision({}, options, "catalog")
    const step = { kind: "call", tool: toolName }
    assert.throws(() => catalog.calls([{ toolName: "assistant_step", input: { ...step, args: {} } }]))
    const structured = await modelDecision({}, options, "structured")
    assert.throws(() => structured.structured({ ...step, argsJson: "{}" }))
    assert.equal(structured.structured({ ...step, argsJson: JSON.stringify({ delivery }) }).kind, "call")
})
