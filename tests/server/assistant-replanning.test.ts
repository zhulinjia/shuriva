import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { DialogueReferences } from "../../server/ai/dialogue-references.js"
import { openDialogue } from "../../server/ai/dialogue.js"
import { prepareSources } from "../../server/ai/generation-sources.js"
import { modelDecision } from "../../server/ai/model-decision.js"
import type { TraceEvent } from "../../shared/schemas/assistant-trace.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { assistantInput, fixturePrepareRead, fixtureSchema, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const current = workspaceDocumentSchema.parse({
    version: 2, title: "样本",
    queries: [{ id: "q", datasourceId: sourceId, operation: queryOperation, table: "sample", fields: ["id"], sql: "SELECT id FROM sample" }],
    components: ["first", "second"].map(id => ({ type: "table", id, title: id, queryId: "q" })),
})
const instruction = "把第二张表改名为明细"
const delivery = { goal: "edit", requirements: [{ id: "a", requirement: instruction }] }
const wrongPlan = toolCall("plan_workspace", { delivery, actions: [{ kind: "add", outputs: ["count"] }] })
const replan = toolCall("replan", {})
const name = { type: "component.rename", componentId: "second", title: "明细" }
const update = { type: "component.update", componentId: name.componentId, changes: { title: name.title } }
const propose = (operation: object, extra: object = {}) => toolCall("propose_workspace", { mode: "operations", candidate: { operations: [operation] }, ...extra })
const invalid = propose({ ...name, componentId: "gone" })
const reply = { kind: "finish", blocks: [{ kind: "explanation", text: "缺少有效的修改目标，未提交。" }] }
const sources = {
    getPublic: () => ({ id: sourceId, name: "样本", engine: "sqlite" as const }),
    describe: async () => fixtureSchema({ warnings: [], tables: [{ name: "sample", columns: [{ name: "id", type: "INTEGER" }] }] }),
    isScopeCurrent: () => true, prepareRead: fixturePrepareRead,
}

type Prompt = {
    purpose?: string
    validation?: { code: string }[]
    expected?: { taskId: string; possibleRefs: string[] }[]
    checkpoint?: { ref: string }
}
async function run(steps: object[], request = instruction) {
    const prompts: Prompt[] = []
    const events: TraceEvent[] = []
    const offered: string[][] = []
    const assistant = new WorkspaceAssistant(sources, () => ({
        planEdit(raw, options) { return this.request(raw, options) },
        async request(raw, options) {
            const prompt = raw as Prompt
            prompts.push(prompt)
            offered.push(Object.keys(options.tools))
            if (prompt.purpose === "explain_failure") return reply
            if (prompt.expected) return toolCall("review_delivery", { decision: "deliver",
                items: prompt.expected.map(item => ({ taskId: item.taskId, status: "completed", refs: item.possibleRefs })) })
            const step = steps.shift()
            assert.ok(step, JSON.stringify(prompts.map(p => p.validation)))
            return typeof step === "function" ? step(prompt) : step
        },
    }))
    const blocks = await assistant.turn(assistantInput({ current, datasourceIds: [sourceId], instruction: request }), {
        ...turnOptions, record: event => events.push(event),
    })
    return { blocks, draft: blocks.find(b => b.kind === "draft")?.document, events, offered, prompts }
}

const add = (id: string, operator: string) => ({ type: "component.add",
    component: { type: "count", queryId: "q", id, title: id, filters: [{ field: "id", operator, value: 10 }] } })
const cards = [add("upper", "gt"), add("lower", "lt")]
const aggregate = [
    { type: "query.add", query: { id: "summary", datasourceId: sourceId, sql: "SELECT COUNT(id) AS n FROM sample" } },
    { type: "component.add", component: { id: "total", type: "metric", title: "总数", queryId: "summary", field: "n" } },
]

for (const [label, estimate, actual] of [
    ["C01 one estimated count can deliver two", 1, cards],
    ["C02 two estimated counts can deliver one", 2, cards.slice(0, 1)],
    ["C03 an estimated count can become a SQL aggregate and a metric", 1, aggregate],
    ["C04 matching estimates preserve the same result", 2, cards],
    ["C05 a direct submission needs no plan", 0, cards],
] as const) test(label, async () => {
    const requirement = actual === aggregate ? "汇总为一个指标" : "按条件分别统计"
    const goal = { goal: "edit", requirements: [{ id: "a", requirement }] }
    const plan = toolCall("plan_workspace", { delivery: goal, actions: [{ kind: "add", outputs: Array(estimate).fill("count") }] })
    const steps = [
        ...estimate ? [plan] : [],
        ...actual === aggregate ? [toolCall("describe_dataset", { sourceId, tableName: "sample" })] : [],
        toolCall("propose_workspace", { mode: "operations", candidate: { operations: actual }, ...!estimate && { delivery: goal } }),
    ]
    const { draft, events, prompts, blocks } = await run(steps, requirement)
    assert.ok(draft, JSON.stringify(blocks))
    assert.deepEqual(draft.components.slice(0, 2), current.components)
    assert.deepEqual(draft.components.slice(2), actual.flatMap(op => "component" in op ? [op.component] : []))
    assert.deepEqual(draft.queries[0], current.queries[0])
    if (actual === aggregate) assert.equal(draft.queries[1]?.sql, "SELECT COUNT(id) AS n FROM sample")
    assert.equal(events.filter(e => e.kind === "tool" && e.tool === "propose_workspace").length, 1)
    assert.ok(!prompts.some(p => p.validation?.length))
})

test("C28 repeated pure plans warn before stopping and still permit a valid operation", async () => {
    const rejected = await run([wrongPlan, wrongPlan, wrongPlan])
    assert.equal(rejected.draft, undefined)
    assert.equal(rejected.prompts.length, 4)
    assert.partialDeepStrictEqual(rejected.prompts[2], { progress: { repeatWouldStop: true } })
    assert.partialDeepStrictEqual(rejected.prompts[3], { purpose: "explain_failure", failedCheck: { tool: "plan_workspace", code: "missing_edit" } })
    const corrected = await run([wrongPlan, wrongPlan, propose(name)])
    assert.equal(corrected.draft?.components[1]?.title, name.title)
})

test("B17 repeated batches preserve all four contracts and warn before stopping an unproductive follow-up", async t => {
    const refs = new DialogueReferences()
    const scope = await prepareSources(sources, new Set([sourceId]), t.signal)
    const saved = workspaceDocumentSchema.parse({ ...current,
        components: [{ ...current.components[0], title: "已核实" }, current.components[1]],
    })
    const workspaceId = randomUUID(), conversationId = randomUUID()
    const input = (document: typeof current, revision: number) => ({
        ...assistantInput({ current: document, datasourceIds: [sourceId], instruction }),
        conversationId, editor: { kind: "saved" as const, workspaceId, revision, document, localRevision: 0 },
    })
    const dialogueRef = openDialogue(refs, turnOptions.session, input(current, 1), scope, undefined, current, current)
        .finish([{ kind: "draft", mode: "edit", document: saved }])
    const plans = ["plan.add", "plan.update"]
    const contracts = ["component.count", "operation.component.add"]
    const toolName = "list_workspace_capabilities"
    for (const stop of [false, true]) {
        const events: TraceEvent[] = []
        let turn = 0
        const assistant = new WorkspaceAssistant(sources, () => ({
            planEdit(raw, options) { return this.request(raw, options) },
            async request(raw, options) {
                const prompt = raw as { purpose?: string; results: { data?: { contract?: string } }[] }
                if (prompt.purpose === "explain_failure") return reply
                assert.ok(options.declareDelivery)
                const decision = await modelDecision(raw, options, "native")
                const lookups = [plans, contracts, plans, plans, [plans[0]]][turn++]
                assert.ok(lookups)
                if (turn === 4) {
                    assert.partialDeepStrictEqual(raw, { progress: { repeatWouldStop: true } })
                    assert.deepEqual(prompt.results.map(r => r.data?.contract).sort(), [...plans, ...contracts].sort())
                    assert.ok(decision.tools.plan_workspace && decision.tools.propose_workspace)
                    if (!stop) return decision.calls([{ toolName: "plan_workspace", input: {
                        delivery, actions: [{ kind: "rename", targetId: "second", title: name.title }],
                    } }])
                }
                return decision.calls(lookups.map(contract => ({ toolName, input: { contract } })))
            },
        }), { dialogues: refs, assertSavedEditor: () => saved })
        const blocks = await assistant.turn({ ...input(saved, 2), dialogueRef }, { ...turnOptions, record: e => events.push(e) })
        assert.equal(events.filter(e => e.kind === "tool" && e.tool === toolName).length, 4)
        assert.equal(turn, 4)
        if (stop) assert.ok(blocks.some(b => (b.kind === "question" || b.kind === "text") && b.blocked === "repeat_read"))
        else assert.equal(blocks.find(b => b.kind === "draft")?.document.components[1]?.title, name.title)
    }
})

test("B18–19 replanning after a missing target lets the very same rename and its update equivalent pass validation", async () => {
    const expected = { ...current, components: [current.components[0], { ...current.components[1], title: name.title }] }
    for (const operation of [name, update]) {
        const direct = await run([propose(operation, { delivery })])
        assert.deepEqual(direct.draft, expected)
        const revised = await run([wrongPlan, propose(operation)])
        assert.deepEqual(revised.draft, direct.draft)
        assert.equal(revised.prompts.some(p => p.validation?.length), false)
        for (const rejected of [1, 3]) {
            const trial = await run([wrongPlan, ...Array(rejected).fill(invalid), replan, propose(operation)])
            assert.deepEqual(trial.draft, direct.draft)
            assert.equal(trial.events.filter(e => e.kind === "decision" && e.reason === "split").length, Number(rejected === 3))
            assert.ok(trial.offered.at(-1)?.includes("plan_workspace"))
            assert.partialDeepStrictEqual(trial.prompts.at(-1), { delivery })
        }
    }
})

test("C23 a warning after repeated proposals allows normal reads, another plan or direct delivery", async () => {
    const prefix = [wrongPlan, invalid, invalid, invalid]
    const plan = toolCall("plan_workspace", { actions: [{ kind: "rename", targetId: "second", title: "明细" }] })
    const read = toolCall("describe_workspace", {})
    for (const steps of [[plan], [read, plan], [propose(name)], [propose(name, { checkpoint: true }), reply]]) {
        const trial = await run([...prefix, ...steps])
        assert.equal(trial.draft?.components[1]?.title, name.title)
        assert.equal(trial.events.filter(e => e.kind === "decision" && e.reason === "split").length, 1)
        for (const tool of ["describe_workspace", "plan_workspace", "propose_workspace", "validate_query", "replan"]) {
            assert.ok(trial.offered[prefix.length]?.includes(tool), tool)
        }
        assert.ok(!trial.offered[prefix.length]?.includes("apply_field_dictionary"))
    }
})

test("B23 resumed editing can group operations and review all retained requirements", async () => {
    const goal = { ...delivery, review: true, requirements: [...delivery.requirements, { id: "b", requirement: "第一张表改名为汇总" }] }
    const planned = toolCall("plan_workspace", { ...wrongPlan.args, delivery: goal })
    const start = propose(name, { stage: { groups: [["a"], ["b"]] }, targets: [{ taskId: "a", componentId: "second", kind: "component" }] })
    const next = (prompt: Prompt) => {
        assert.ok(prompt.checkpoint?.ref)
        return propose({ ...name, componentId: "first", title: "汇总" }, {
            stage: { from: prompt.checkpoint.ref }, targets: [{ taskId: "b", componentId: "first", kind: "component" }],
        })
    }
    const trial = await run([planned, invalid, invalid, invalid, replan, start, next], instruction + "，第一张表改名为汇总")
    assert.deepEqual(trial.draft?.components.map(c => c.title), ["汇总", "明细"])
    assert.deepEqual(trial.prompts.at(-1)?.expected?.map(i => i.taskId), ["a", "b"])
    assert.equal(trial.events.filter(e => e.kind === "decision" && e.reason === "split").length, 1)
})


test("B23 a resumed follow-up delivers the latest accepted draft instead of restoring an older checkpoint", async () => {
    for (const prefix of [[], [wrongPlan, invalid, invalid, invalid, replan]]) {
        const trial = await run([...prefix,
            propose({ ...name, title: "第一版" }, { checkpoint: true }),
            propose(name, { followUp: true }),
            { kind: "finish", blocks: [{ kind: "text", text: "已完成。" }] },
        ])
        assert.equal(trial.draft?.components[1]?.title, name.title)
    }
})
