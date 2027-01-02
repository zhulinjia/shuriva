import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { TurnBudget } from "../../server/ai/model-budget.js"
import { projectStep } from "../../server/ai/step-context.js"
import { pageStatus } from "../../server/ai/tools/catalog-page.js"
import { TurnResults, type Observation } from "../../server/ai/turn-results.js"
import { WorkspaceTools } from "../../server/ai/workspace-tools.js"
import { assertDraft, readProposal, scriptedReads, toolCall } from "../fixtures/assistant-input.js"

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
const tool = "list_workspace_capabilities"
const instruction = "生成异常记录工作台，保留明细和统计，核对布局。"

function help(ref: string, args: object): Observation {
    const registry = new WorkspaceTools({
        signal: new AbortController().signal, sources: [],
        getDataset: () => assert.fail("Parameter help cannot access data"),
    })
    const reply = registry.run(tool, args)
    assert.ok(reply.ok)
    return { ref, tool, data: reply.data }
}

const documents = [
    help("r1", { contract: "layout" }),
    help("r2", { contract: "component.table", section: "controls" }),
    help("r3", { category: "component" }),
    help("r4", { contract: "component.metric" }),
    help("r5", { contract: "component.chart" }),
]
const focus = { validation: [{ tool: "propose_workspace", path: ["candidate", "layout"], knowledge: { contract: "layout" } }] }

function sentBatch(items = documents, budget = new TurnBudget(defaultAssistantLimits), envelopeBytes = 0) {
    const pages = new TurnResults()
    for (const observation of items) pages.add({ observation }, true)
    const prompt = { instruction, results: pages.observations() }
    const first = projectStep(prompt, pages, budget, false, false)
    assert.deepEqual(first.view, prompt)
    assert.deepEqual(projectStep(prompt, pages, budget, true, false).view, prompt)
    budget.reserve(first.bytes + envelopeBytes, first.bytes)
    pages.consumeWindow()
    return { pages, budget, prompt }
}

test("large tool definitions do not inflate background help replay after a short lookup", t => {
    const { pages, budget, prompt } = sentBatch(documents, new TurnBudget(), 48 * 1024)
    const fresh = { ref: "r6", tool: "describe_dataset", data: {
        sourceId: randomUUID(), name: "events", columns: [{ name: "id", type: "INTEGER" }],
    } }
    pages.add({ observation: fresh }, true)
    const input = { ...prompt, results: pages.observations() }
    const next = projectStep(input, pages, budget, false, false)
    const results = next.view.results as Observation[]
    assert.equal(next.deferred, documents.length)
    assert.deepEqual(results.at(-1), fresh)
    assert.deepEqual(next.view, { ...input, results })
    assert.deepEqual(results[1]?.data, { deferred: true, contract: "component.table", section: "controls" })
    assert.deepEqual(pages.observations(), input.results)
    const saved = size(input) - next.bytes
    assert.equal(saved, documents.reduce((sum, item) => sum + pages.restoreBytes(item.ref), 0))
    t.diagnostic(JSON.stringify({ full: size(input), sent: next.bytes, saved }))
})

test("ordinary cache hits stay complete on the next send but only explicit recall keeps a comparison active", () => {
    const { pages, budget, prompt } = sentBatch()
    const current = () => projectStep({ ...prompt, ...focus }, pages, budget, false, false).view.results as Observation[]
    const ref = "r2"
    for (const restored of [false, true]) {
        assert.equal(pages.restore(ref), restored)
        assert.deepEqual(pages.window(1, true)[1], documents[1])
        assert.deepEqual(current()[1], documents[1])
        pages.consumeWindow()
        assert.deepEqual(current()[1]?.data, { deferred: true, contract: "component.table", section: "controls" })
        pages.consumeWindow()
    }
    // Presenting the same ref by a different route cannot renew its progress credit.
    assert.equal(pages.recall({ refs: [ref] }), false)
    assert.deepEqual(current()[1], documents[1])
    pages.consumeWindow()
    assert.deepEqual(current()[1], documents[1])
})

test("same-table references distinguish column and relation pages without exposing inputs or granting a partial recall", () => {
    const pages = new TurnResults()
    const sourceId = randomUUID()
    const common = { sourceId, name: "events" }
    const entries = [
        { ...pageStatus(45, 40), relationPage: pageStatus(10, 8) },
        { ...pageStatus(45, 5, 40), relationPage: pageStatus(10, 2, 8) },
        { ...pageStatus(45, 0, 100), relationPage: { ...pageStatus(10, 2), nextCursor: "private_key" } },
    ]
    for (const [i, page] of entries.entries()) pages.add({ observation: {
        ref: "r" + i, tool: "describe_dataset", data: { ...common, ...page, description: "private_description".repeat(40) },
    } })
    const receipt = { ref: "r3", tool: "validate_query", data: { fields: ["id"] } }
    pages.add({ observation: receipt })
    const before = pages.window(1, true)
    assert.deepEqual(before.slice(0, 3).map(item => item.data), [
        { deferred: true, ...common, columnPage: { cursor: 0, returned: 40 }, relationPage: { cursor: 0, returned: 8 } },
        { deferred: true, ...common, columnPage: { cursor: 40, returned: 5 }, relationPage: { cursor: 8, returned: 2 } },
        { deferred: true, ...common },
    ])
    assert.doesNotMatch(JSON.stringify(before), /private_/)
    const extra = size(pages.observations()[1]) - size(before[1])
    assert.equal(pages.restoreBytes("r1"), extra)
    assert.throws(() => pages.recall({ refs: ["r1", "r3"] }))
    assert.throws(() => pages.recall({ refs: ["r1", "r99"] }))
    assert.throws(() => pages.recall({ refs: ["r1"] }, extra - 1))
    assert.deepEqual(pages.window(1, true), before)
    assert.ok(pages.recall({ refs: ["r1"] }, extra))
    assert.deepEqual(pages.window(1, true), [before[0], pages.observations()[1], before[2], receipt])
})

test("layout feedback keeps its contract while previously delivered unrelated documentation yields to a recall index", t => {
    const { pages, budget, prompt } = sentBatch()
    const input = { ...prompt, ...focus }
    // Compare the two projections on the same observations, delivery, request
    // size and cumulative budget, before either view is sent to a model.
    const room = budget.limits.promptKiB * 1024 - size({ ...input, results: [] })
    const prior = { ...input, results: pages.window(room, false, budget.usage.bytes / budget.usage.requests) }
    const before = size(prior)
    const next = projectStep(input, pages, budget, false, false)
    const after = size(next.view)
    t.diagnostic(JSON.stringify({ source: size(input), before, after, saved: before - after }))
    assert.equal(next.bytes, after)
    assert.equal(next.sourceBytes, size(input))
    assert.ok(after < before)
    assert.deepEqual(next.view, { ...input, results: [
        documents[0],
        { ref: "r2", tool, data: { deferred: true, contract: "component.table", section: "controls" } },
        { ref: "r3", tool, data: { deferred: true, categories: ["component"] } },
        { ref: "r4", tool, data: { deferred: true, contract: "component.metric" } },
        { ref: "r5", tool, data: { deferred: true, contract: "component.chart" } },
    ] })
    assert.deepEqual(pages.observations(), documents)
    assert.equal(budget.usage.requests, 1)
})

test("a final request can still use all the help that fits when there is no decision left for recall", () => {
    const { pages, budget, prompt } = sentBatch(documents, new TurnBudget({ ...defaultAssistantLimits, modelRequests: 2 }))
    assert.equal(budget.remainingRequests, 1)
    const input = { ...prompt, ...focus }
    assert.deepEqual(projectStep(input, pages, budget, false, false).view, input)
    const finish = { ...input, progress: { next: "finish" } }
    assert.deepEqual(projectStep(finish, pages, new TurnBudget(), false, false).view, finish)
})

test("a tight projection removes a repeated suggestion without hiding authorized actions or the current failure", () => {
    const edit = { op: "place_component", componentIndex: 1, path: ["candidate", "layout", "children"] }
    const input = { ...focus, instruction, revision: 2, layoutEdits: [edit], repairImpact: { layoutCheck: "clear" },
        suggestedRepair: { revision: 2, edits: [edit] }, correction: "可用 suggestedRepair", results: [] }
    const { view } = projectStep(input, undefined, new TurnBudget(), true, false)
    assert.partialDeepStrictEqual(view, { ...focus, revision: 2, instruction, layoutEdits: [edit] })
    assert.doesNotMatch(JSON.stringify(view), /suggestedRepair|repairImpact/)
    assert.deepEqual(projectStep(input, undefined, new TurnBudget(), false, false).view, input)
})

test("a recalled pair stays available across subsequent decisions and a new inspection can bring back its own contract", () => {
    const { pages, budget, prompt } = sentBatch()
    const project = (extra: object = {}, tight = false) =>
        projectStep({ ...prompt, ...focus, ...extra }, pages, budget, tight, false).view.results as Observation[]
    project()
    pages.consumeWindow()
    const refs = ["r2", "r4"]
    assert.ok(pages.recall({ refs }))
    const selected = (view: Observation[]) => view.filter(item => refs.includes(item.ref))
    assert.deepEqual(selected(project({}, true)), selected(documents))
    pages.consumeWindow()
    const inspection = { proposalInspection: { pages: [{ section: "component", details: [{ contract: "component.chart" }] }] } }
    const current = project(inspection)
    assert.deepEqual(selected(current), selected(documents))
    assert.deepEqual(current.at(-1), documents.at(-1))
    assert.deepEqual(current[0], documents[0])
    pages.consumeWindow()
    assert.deepEqual(selected(project()), selected(documents))
})

test("a parent contract and the requested section stay visible without replaying a sibling section", () => {
    const items = ["controls", undefined, "columns"].map((section, i) => help("r" + (i + 1), {
        contract: "component.table", section,
    }))
    const { pages, budget, prompt } = sentBatch(items)
    const validation = [{ knowledge: { contract: "component.table", section: "controls.operator" } }]
    const next = projectStep({ ...prompt, validation }, pages, budget, false, false)
    const results = next.view.results as Observation[]
    assert.deepEqual(results.slice(0, 2), items.slice(0, 2))
    assert.deepEqual(results[2]?.data, { deferred: true, contract: "component.table", section: "columns" })
})

test("source-scoped capabilities, schema evidence, receipts and user constraints survive a focused correction", () => {
    const required: Observation[] = [
        help("r6", {}),
        { ref: "r7", tool: "describe_dataset", data: { sourceId: "one", name: "records", columns: ["列".repeat(140)] } },
        { ref: "r8", tool: "validate_query", data: { fields: ["amount"] } },
        { ref: "r9", tool: "update_task_progress", data: { completed: ["one"] } },
    ]
    const { pages, budget, prompt } = sentBatch([...documents, ...required])
    const input = {
        ...prompt, ...focus, workingMemory: [{ kind: "decision", text: "仅查看，不分派" }],
        taskProgress: { items: [{ id: "list", requirement: instruction, status: "in_progress" }] },
        correctionMemory: [{ tool: "propose_workspace", attempts: 2, status: "failed" }],
    }
    const next = projectStep(input, pages, budget, false, false)
    const results = next.view.results as Observation[]
    assert.deepEqual(next.view, { ...input, results })
    assert.deepEqual(results.slice(documents.length), required)
    assert.ok(next.deferred > 0)
})

test("a component issue in a real assistant turn preserves optional correction, recall and submission", async () => {
    const sourceId = randomUUID()
    const calls = ["component.table", "component.chart"].map(contract => toolCall(tool, { contract }))
    const path = ["candidate", "components", 0, "controls", 0]
    const control = { field: "state", operator: "eq" }
    const broken = readProposal(sourceId, "SELECT state FROM events", [{
        type: "table", id: "list", queryId: "q", title: "记录", controls: [{ ...control, placeholder: "private-input" }],
    }])
    const patch = toolCall("repair_proposal", { revision: 1, edits: [{ path, op: "keep_declared" }] })
    const trial = scriptedReads(sourceId, [
        toolCall("describe_dataset", { sourceId, tableName: "events" }), { kind: "metadata", calls },
        broken, toolCall("recall_results", { refs: ["r3"] }), patch,
    ])
    const draft = assertDraft(await trial.run(instruction))
    const steps = trial.requests as { results: Observation[] }[]
    const original = steps[2]!.results
    assert.deepEqual(steps[3]!.results.slice(0, 2), original.slice(0, 2))
    assert.partialDeepStrictEqual(steps[3]!.results[2], { data: { deferred: true, contract: "component.chart" } })
    assert.deepEqual(steps[4]!.results, original)
    for (const name of ["recall_results", "repair_proposal", "propose_workspace"]) assert.ok(trial.contracts[3]?.includes(name))
    assert.equal(trial.prepared.length, 1)
    assert.partialDeepStrictEqual(draft.components[0], { controls: [control] })
    assert.doesNotMatch(JSON.stringify(trial.requests), /private-input/)
})

test("tight projection protects newly requested pages before optional dialogue", () => {
    const pages = new TurnResults()
    const observation = { ref: "r1", tool, data: { text: "p".repeat(7000) } }
    pages.add({ observation }, true)
    const dialogue = ["first", "m".repeat(6000), "last"]
    const input = { dialogue, historySize: 3, instruction: "x".repeat(38000), results: [observation] }
    const budget = new TurnBudget({ ...defaultAssistantLimits, promptKiB: 48 })
    const projection = projectStep(input, pages, budget, false, false)
    assert.ok(projection.bytes <= 48 * 1024)
    assert.deepEqual(projection.view.dialogue, ["first", "last"])
    assert.deepEqual(projection.view.results, [observation])
})

test("a cached page cannot force the latest binding back into a small window after eviction", () => {
    const pages = new TurnResults()
    const first = { tool: "describe_dataset", ref: "r1", data: { sourceId: "db", name: "first", fields: "a".repeat(600) } }
    const last = { tool: "describe_dataset", ref: "r2", data: { sourceId: "db", name: "last", fields: "b".repeat(600) } }
    for (const observation of [first, last]) pages.add({ observation }, true)
    pages.window(Infinity)
    pages.consumeWindow()
    assert.equal(pages.restore("r1"), false)
    assert.deepEqual(pages.window(Infinity, false, 0), [first, last])
    // The array brackets are charged by projectStep outside the page budget.
    const tight = pages.window(size([first, last]) - size([]) - 1)
    assert.deepEqual(tight[0], first)
    assert.partialDeepStrictEqual(tight[1], { data: { deferred: true } })
    pages.consumeWindow()
    assert.partialDeepStrictEqual(pages.window(1, true)[1], { data: { deferred: true } })
})

test("a focus choice changes replay priority atomically without admitting a private result", () => {
    const { pages } = sentBatch()
    pages.add({ observation: { ref: "r9", tool: "validate_query", data: {} } })
    pages.selection(["r1"])!()
    assert.throws(() => pages.selection(["r2", "r9"]))
    assert.deepEqual(pages.focus, ["r1"])
    const minimal = pages.window(0, true)
    const room = size(minimal) + pages.restoreBytes("r1")
    assert.deepEqual(pages.window(room)[0], documents[0])
    assert.equal(pages.observations().length, documents.length + 1)
})
