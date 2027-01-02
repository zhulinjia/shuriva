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
    version: 3, title: "样本",
    queries: [{ id: "q", datasourceId: sourceId, operation: queryOperation, table: "sample", fields: ["id"], sql: "SELECT id FROM sample" }],
    components: ["first", "second"].map(id => ({ type: "table", id, title: id, queryId: "q" })),
})
const instruction = "把第二张表改名为明细"
const inspect = toolCall("describe_workspace", {})
const name = { type: "component.update", componentId: "second", changes: { title: "明细" } }
const propose = (operation: object, extra: object = {}) => toolCall("propose_workspace", { operations: [operation], ...extra })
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
    checkpoint?: { ref: string }
}
async function run(steps: object[], request = instruction) {
    const prompts: Prompt[] = []
    const events: TraceEvent[] = []
    const offered: string[][] = []
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(raw, options) {
            const prompt = raw as Prompt
            prompts.push(prompt)
            offered.push(Object.keys(options.tools))
            if (prompt.purpose === "explain_failure") return reply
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

test("a layout discussion can accompany a business choice without committing an edit", async () => {
    const request = "先讨论这两张表怎么布置，不要修改"
    const read = toolCall("describe_workspace", {})
    const design = { kind: "text", text: "建议将高频查看的表放在上方，减少滚动。需要逐行比对时可改为并排。" }
    const choice = { kind: "question", text: "日常更常逐行比对，还是单独查看？" }
    const trial = await run([read, { kind: "finish", blocks: [design, choice] }], request)
    assert.deepEqual(trial.blocks.map(b => b.kind), ["text", "question"])
    assert.partialDeepStrictEqual(trial.blocks, [design, choice])
    assert.deepEqual(trial.events.filter(e => e.kind === "tool").map(e => e.tool), ["describe_workspace"])
    assert.equal(trial.draft, undefined)
})

test("public preflight supports explicit discussion and a rejected read batch creates no commitment", async () => {
    const read = toolCall("describe_dataset", { sourceId, tableName: "sample" })
    const preflight = toolCall("validate_query", { sourceId, sql: "SELECT id FROM sample" })
    const batch = { kind: "metadata", calls: [read, toolCall("describe_dataset", { tableName: 123 })] }
    const text = { kind: "text", text: "建议将编号列放在左侧，保留右侧空间用于详情。" }
    const choice = { kind: "question", text: "是否需要同时查看两张表？" }
    for (const steps of [[read, preflight], [batch]]) {
        const advice = steps[0] === batch ? text : { ...text, kind: "explanation" }
        for (const blocks of [[advice], [advice, choice]]) {
            const trial = await run([...steps, { kind: "finish", blocks }], "只分析布局，不修改工作台")
            assert.partialDeepStrictEqual(trial.blocks, blocks.map(b => b === advice ? text : b))
            if (advice !== text) {
                const first = trial.blocks[0]
                assert.ok(first?.kind === "text" && !first.blocked && first.systemFacts?.includes("未执行查询"))
            }
            assert.equal(trial.draft, undefined)
            assert.deepEqual(trial.events.filter(e => e.kind === "tool").map(e => e.tool),
                steps[0] === batch ? [] : ["describe_dataset", "validate_query"])
        }
    }
})

test("a failed preflight stays visible after a successful sibling until corrected", async () => {
    const read = toolCall("describe_dataset", { sourceId, tableName: "sample" })
    const check = (sql: string) => toolCall("validate_query", { sourceId, sql })
    const good = check("SELECT id FROM sample")
    const bad = check("SELECT missing FROM sample")
    const text = { kind: "text", text: "建议按编号排列。" }
    const summary = { kind: "finish", blocks: [{ ...text, kind: "explanation" }] }
    for (const steps of [[good, bad], [{ kind: "metadata", calls: [good, bad] }]]) {
        const blocked = await run([read, ...steps, { kind: "finish", blocks: [text] }, reply], "先检查方案")
        assert.ok(blocked.prompts.some(p => p.validation?.some(v => v.code === "missing_proposal")))
        assert.doesNotMatch(JSON.stringify(blocked.blocks), /建议按编号排列/)
        const corrected = await run([read, ...steps, check("SELECT id FROM sample ORDER BY id"), summary], "先检查方案")
        assert.partialDeepStrictEqual(corrected.blocks, [text])
        const first = corrected.blocks[0]
        assert.ok(first?.kind === "text" && !first.blocked && first.systemFacts?.includes("未执行查询"))
    }
})

test("discussing a design cannot discharge a rejected proposal or an atomic request", async () => {
    const read = toolCall("describe_workspace", {})
    const atomic = propose({ ...name, componentId: "gone" }, { allOrNothing: true })
    const claim = { kind: "finish", blocks: [{ kind: "text", text: "工作台已保存" }] }
    for (const steps of [[atomic], [read, invalid], [invalid, read]]) {
        const trial = await run([...steps, claim, reply])
        assert.equal(trial.draft, undefined)
        assert.partialDeepStrictEqual(trial.prompts.at(-1), { validation: [{ code: "missing_proposal" }] })
        assert.partialDeepStrictEqual(trial.blocks, [{ kind: "text", blocked: "validation" }])
        assert.doesNotMatch(JSON.stringify(trial.blocks), /工作台已保存/)
    }
})

const checkCards = toolCall("check_workspace", { operations: cards })
const checkOne = toolCall("check_workspace", { operations: cards.slice(0, 1) })
for (const [label, check, actual] of [
    ["C01 a static check on one count can precede two actual counts", checkOne, cards],
    ["C02 two checked counts can become a single submission", checkCards, cards.slice(0, 1)],
    ["C03 a checked count can become a SQL aggregate and a metric", checkOne, aggregate],
    ["C04 checking and submitting the same candidate preserves the result", checkCards, cards],
    ["C05 a direct submission needs no preliminary check", undefined, cards],
] as const) test(label, async () => {
    const requirement = actual === aggregate ? "汇总为一个指标" : "按条件分别统计"
    const steps = [
        ...check ? [check] : [],
        ...actual === aggregate ? [toolCall("describe_dataset", { sourceId, tableName: "sample" })] : [],
        toolCall("propose_workspace", { operations: actual }),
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

test("C28 retired planning calls never apply an edit and can be replaced with a real proposal", async () => {
    for (const retired of [toolCall("plan_workspace", { actions: [{ kind: "rename", targetId: "second", title: "旧" }] }),
        toolCall("replan", {})]) {
        const corrected = await run([retired, propose(name)])
        assert.equal(corrected.draft?.components[1]?.title, name.changes.title)
        assert.ok(corrected.offered.every(tools => !tools.includes(retired.tool)))
        assert.partialDeepStrictEqual(corrected.prompts[1], { validation: [{ code: "unavailable_tool" }] })
        assert.equal(corrected.events.filter(e => e.kind === "tool" && e.tool === "propose_workspace").length, 1)
    }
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
    const alternatives = ["operation.component.copy", "operation.workspace.rename"]
    const contracts = ["operation.workspace.describe", "operation.component.remove"]
    const toolName = "list_workspace_capabilities"
    for (const stop of [false, true]) {
        const events: TraceEvent[] = []
        let turn = 0
        const assistant = new WorkspaceAssistant(sources, () => ({
            async request(raw, options) {
                const prompt = raw as { purpose?: string; results: { data?: { contract?: string } }[] }
                if (prompt.purpose === "explain_failure") return reply
                assert.ok(!Object.hasOwn(prompt, "delivery"))
                const decision = await modelDecision(raw, options, "native")
                const lookups = [alternatives, contracts, alternatives, alternatives, [alternatives[0]]][turn++]
                assert.ok(lookups)
                if (turn === 4) {
                    assert.partialDeepStrictEqual(raw, { progress: { repeatRisk: true } })
                    assert.deepEqual(prompt.results.map(r => r.data?.contract).sort(), [...alternatives, ...contracts].sort())
                    assert.ok(!decision.tools.plan_workspace && decision.tools.propose_workspace)
                    if (!stop) return decision.calls([{ toolName: "propose_workspace", input: { operations: [name] } }])
                }
                return decision.calls(lookups.map(contract => ({ toolName, input: { contract } })))
            },
        }), { dialogues: refs, assertSavedEditor: () => saved })
        const blocks = await assistant.turn({ ...input(saved, 2), dialogueRef }, { ...turnOptions, record: e => events.push(e) })
        assert.equal(events.filter(e => e.kind === "tool" && e.tool === toolName).length, 4)
        assert.equal(turn, stop ? 5 : 4)
        if (stop) assert.ok(blocks.some(b => (b.kind === "question" || b.kind === "text") && b.blocked === "repeat_read"))
        else assert.equal(blocks.find(b => b.kind === "draft")?.document.components[1]?.title, name.changes.title)
    }
})

test("B18–19 replanning after a missing target lets the original title change pass validation", async () => {
    const expected = { ...current, components: [current.components[0], { ...current.components[1], title: name.changes.title }] }
    const direct = await run([propose(name)])
    assert.deepEqual(direct.draft, expected)
    const revised = await run([checkOne, propose(name)])
    assert.deepEqual(revised.draft, direct.draft)
    assert.equal(revised.prompts.some(p => p.validation?.length), false)
    for (const rejected of [1, 3]) {
        const trial = await run([checkOne, ...Array(rejected).fill(invalid), inspect, propose(name)])
        assert.deepEqual(trial.draft, direct.draft)
        assert.equal(trial.events.filter(e => e.kind === "decision" && e.reason === "retry" && e.tool === "propose_workspace").length, Number(rejected === 3))
        assert.ok(trial.offered.at(-1)?.includes("propose_workspace"))
        assert.ok(!Object.hasOwn(trial.prompts.at(-1)!, "delivery"))
    }
})

test("C23 a warning after repeated proposals allows normal reads, static checks or direct delivery", async () => {
    const prefix = [invalid, invalid, invalid]
    for (const steps of [[checkOne, propose(name)], [inspect, propose(name)], [propose(name)], [propose(name, { continue: true }), reply]]) {
        const trial = await run([...prefix, ...steps])
        assert.equal(trial.draft?.components[1]?.title, name.changes.title)
        assert.equal(trial.events.filter(e => e.kind === "decision" && e.reason === "retry" && e.tool === "propose_workspace").length, 1)
        for (const tool of ["describe_workspace", "check_workspace", "propose_workspace", "validate_query"]) {
            assert.ok(trial.offered[prefix.length]?.includes(tool), tool)
        }
        assert.ok(!trial.offered[prefix.length]?.includes("apply_field_dictionary"))
    }
})

test("B23 resumed editing can group operations and preserve the actual earlier edits", async () => {
    const start = propose(name, { continue: true })
    const next = (prompt: Prompt) => {
        assert.ok(prompt.checkpoint?.ref)
        return propose({ ...name, componentId: "first", changes: { title: "汇总" } }, {
            baseRef: prompt.checkpoint.ref,
        })
    }
    const trial = await run([checkOne, invalid, invalid, invalid, inspect, start, next], instruction + "，第一张表改名为汇总")
    assert.deepEqual(trial.draft?.components.map(c => c.title), ["汇总", "明细"])
    assert.equal(trial.prompts.length, 7)
    assert.equal(trial.events.filter(e => e.kind === "decision" && e.reason === "retry" && e.tool === "propose_workspace").length, 1)
})


test("B23 a resumed follow-up delivers the latest accepted draft instead of restoring an older checkpoint", async () => {
    for (const prefix of [[], [checkOne, invalid, invalid, invalid, inspect]]) {
        const trial = await run([...prefix,
            propose({ ...name, changes: { title: "第一版" } }, { continue: true }),
            propose(name, { followUp: true }),
            { kind: "finish", blocks: [{ kind: "text", text: "已完成。" }] },
        ])
        assert.equal(trial.draft?.components[1]?.title, name.changes.title)
    }
})
