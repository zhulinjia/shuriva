import { sameEffectInputs } from "../../server/ai/delivery-effects.js"
import type { Turn, Call } from "../../server/ai/turn-state.js"
import type { CandidateBlock } from "../../server/ai/candidate-validation.js"
import { TurnFailures } from "../../server/ai/turn-failures.js"
import { TurnBudget } from "../../server/ai/model-budget.js"
import { reviewDraft } from "../../server/ai/delivery-review.js"
import { deliveredProgress } from "../../server/ai/task-delivery.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { deliveryFacts, type DeliveryFact } from "../../server/ai/delivery-facts.js"
import { matchTarget } from "../../server/ai/delivery-match.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { queryOperation, workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { assistantInput, fixturePrepareRead, fixtureSchema, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const query = { id: "q", datasourceId: sourceId, table: "sample", fields: ["received", "amount"], operation: queryOperation,
    sql: "SELECT received, amount FROM sample" }
const card = { id: "a", title: "private-label", queryId: query.id, type: "count" }
const chart = { ...card, id: "trend", type: "chart", chartType: "line", xField: "received", yField: "amount" }
const metric = { ...card, id: "total", type: "metric", field: "amount" }
const day = (offset: number) => ({ field: "received", range: { type: "calendar", unit: "day", offset } })
const cards = [{ ...card, period: day(0) }, { ...card, id: "b", period: day(-1) }]
const document = (components: object[], binding: object = query) =>
    workspaceDocumentSchema.parse({ version: 2, title: "示例", queries: [binding], components })

function facts(current: WorkspaceDocument, before?: WorkspaceDocument) {
    const result = deliveryFacts({ candidates: {
        reportTargets: draft => new Set(draft.document.components.map(c => c.id)),
        recordForm: c => ({ form: c.form, targeted: false }), reviewBaseline: () => before,
    } }, { kind: "draft", mode: before ? "edit" : "create", document: current })
    assert.doesNotMatch(JSON.stringify([...result.values()]), /SELECT|private-|2031-07|918273|912834|937451/)
    return result
}

test("B27 cards sharing one query expose separate relative ranges and distinguish identical or absent periods", () => {
    const periods = (components: object[]) => [...facts(document(components)).values()]
        .filter(f => f.kind === "count").map(f => f.effect?.period)
    assert.deepEqual(periods(cards), [day(0), day(-1)])
    assert.deepEqual(periods(cards.map(c => ({ ...c, period: day(0) }))), [day(0), day(0)])
    assert.deepEqual(periods([card, { ...card, id: "b" }]), [undefined, undefined])
})

test("B28 only the changed statistical role proves an effect, caption edits do not", () => {
    const original = document([chart, metric, card])
    const renamed = facts(document([chart, metric, card].map(c => ({ ...c, title: "另外的标题" }))), original)
    for (const fact of renamed.values()) {
        if (["count", "metric", "chart"].includes(fact.kind)) assert.equal(fact.change, "preserved")
    }
    const y = { taskId: "a", componentId: chart.id, kind: "chart", role: "y", field: "amount", intent: "changed" } as const
    assert.equal(matchTarget(y, renamed).issue, "review_intent_mismatch")
    const changed = facts(document([{ ...chart, analysis: { warning: 918273, warningOperator: "gt" } }, metric, card]), original)
    const target = matchTarget(y, changed)
    assert.equal(target.refs.length, 1)
    assert.partialDeepStrictEqual(changed.get(target.refs[0]!), { effect: { warning: true } })
    assert.equal(matchTarget({ ...y, role: "x", field: "received" }, changed).issue, "review_intent_mismatch")
})

test("B29 review exposes time and aggregate structure but keeps fixed dates, thresholds and filter literals local", () => {
    const range = { type: "fixed", from: "2031-07-01", to: "2031-07-31" }
    const fixed = { ...card, period: { field: "received", range },
        kpi: { baseline: 912834, target: 937451, warning: { operator: "gt", value: 918273 } },
        filters: [{ field: "amount", operator: "eq", value: "private-amount" }] }
    const count = [...facts(document([fixed])).values()].find(f => f.kind === "count")
    assert.partialDeepStrictEqual(count, { effect: { period: { field: "received", range: { type: "fixed" } },
        warning: true, target: true, baseline: true, filters: [{ field: "amount", operator: "eq" }] } })
    const time = { unit: "week", fill: "zero", range }
    const analysis = { summary: true, target: 937451, warning: 918273 }
    const measure = { fn: "sum", as: "amount", field: "units" }
    const aggregate = { ...query, sql: "SELECT DATE(created) AS received, SUM(units) AS amount FROM sample GROUP BY DATE(created) ORDER BY received ASC",
        timeAxis: { field: "created", as: "received", unit: "day" },
        annotations: { dimensions: ["received"], measures: [measure] } }
    const values = [...facts(document([{ ...chart, time, analysis }, metric], aggregate)).values()]
    assert.partialDeepStrictEqual(values.find(f => f.kind === "metric"), { effect: { aggregate: "sum" } })
    assert.partialDeepStrictEqual(values.find(f => f.role === "x"), { effect: { time: { ...time, range: { type: "fixed" } } } })
    assert.partialDeepStrictEqual(values.find(f => f.role === "y"), { effect: { analysis: { summary: true }, warning: true } })
    const original = document([fixed])
    for (const patch of [
        { period: { field: "received", range: { ...range, from: "2031-07-02" } } },
        { kpi: { ...fixed.kpi, target: 918273 } },
        { filters: [{ ...fixed.filters[0], value: "private-other" }] },
    ]) {
        const changed = facts(document([{ ...fixed, ...patch }]), original)
        const actual = [...changed.values()].find(f => f.kind === "count")
        assert.partialDeepStrictEqual(actual, { change: "changed", effectChanged: true })
        assert.deepEqual(actual?.effect, count?.effect)
    }
})

const instruction = "在现有表旁增加两张卡，分别统计今天和昨天的记录数。"
async function reviewCards(accept: boolean, declared = 0) {
    const current = document([{ ...card, id: "list", type: "table", title: "记录" }])
    const delivery = { goal: "edit", requirements: [{ id: "a", requirement: instruction }] }
    const targets = cards.slice(0, declared).map(c => ({ taskId: "a", kind: "count", componentId: c.id }))
    const proposal = toolCall("propose_workspace", { delivery, ...(declared && { targets }), mode: "operations", candidate: {
        operations: cards.map((c, i) => ({ type: "component.add", component: { ...c, title: i ? "昨天" : "今天" } })),
    } })
    let reviews = 0
    let proposed = false
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id: sourceId, name: "测试", engine: "sqlite" }),
        isScopeCurrent: () => true, prepareRead: fixturePrepareRead,
        describe: async () => fixtureSchema({ warnings: [], tables: [{ name: "sample", columns: [
            { name: "received", type: "DATETIME" }, { name: "amount", type: "INTEGER" },
        ] }] }),
    }, () => ({
        async request(raw, { tools }) {
            const prompt = raw as { instruction?: string; facts: DeliveryFact[]; expected: { taskId: string; possibleRefs: string[] }[] }
            if (tools.review_delivery) {
                reviews++
                assert.equal(prompt.instruction, instruction)
                assert.doesNotMatch(JSON.stringify(raw), /SELECT|private-/)
                const refs = prompt.expected[0]!.possibleRefs
                const selected = prompt.facts.filter(f => refs.includes(f.ref) && f.kind === "count")
                assert.deepEqual(selected.map(f => f.effect?.period), [day(0), day(-1)])
                return toolCall("review_delivery", { decision: "deliver", items: [
                    { taskId: "a", status: "completed", refs: accept ? refs : refs.filter(ref => ref !== selected[1]!.ref) },
                ] })
            }
            if (!proposed) {
                proposed = true
                return proposal
            }
            return { kind: "finish", blocks: [{ kind: "explanation", text: "未能核实全部统计，未交付。" }] }
        },
    }))
    let feedback: unknown
    const blocks = await assistant.turn(assistantInput({ current, datasourceIds: [sourceId], instruction }),
        { ...turnOptions, onFeedback(value) { feedback = value } })
    return { reviews, feedback, draft: blocks.find(b => b.kind === "draft")?.document }
}

test("B30 a single request adding two cards with no explicit targets reviews both effective periods", async () => {
    const result = await reviewCards(true)
    assert.equal(result.reviews, 1)
    assert.deepEqual(result.draft?.components.flatMap(c => c.type === "count" ? [c.period] : []), [day(0), day(-1)])
})

test("B31 citing just one card cannot pass a two-card review even after a retry", async () => {
    for (const declared of [0, 1, 2]) {
        const result = await reviewCards(false, declared)
        assert.equal(result.reviews, 2)
        assert.equal(result.draft?.components.filter(c => c.type === "count").length, 2)
        assert.partialDeepStrictEqual(result.feedback, { reviewEdit: true, taskProgress: { interrupted: true, items: [{ status: "in_progress" }] } })
    }
})

test("B31 final restoration rechecks private thresholds even when the public projections are identical", async () => {
    const page = (warning: number) => document([{ ...chart, analysis: { warning } }])
    const draft: CandidateBlock = { kind: "draft", mode: "edit", document: page(918273) }
    const events: unknown[] = []
    const turn = {
        delivery: { goal: "edit", requirements: [{ id: "t1", requirement: "调整预警" }] },
        context: { surface: "edit", instruction: "调整预警" },
        candidates: { reportTargets: () => new Set([chart.id]), reviewBaseline: () => page(123456) },
        tools: { withinInput: () => true, resolve: (call: Call) => call },
        check() {}, scope: { assertStructureCurrent() {} }, options: { record: (event: unknown) => events.push(event) },
        signal: new AbortController().signal, budget: new TurnBudget(), failures: new TurnFailures(),
        model: { async request(context: unknown) {
            const { expected } = context as { expected: { possibleRefs: string[] }[] }
            assert.doesNotMatch(JSON.stringify(context), /918273|123456|private-|SELECT/)
            return toolCall("review_delivery", { decision: "deliver", items: [
                { taskId: "t1", status: "completed", refs: expected[0]!.possibleRefs },
            ] })
        } },
    } as unknown as Turn
    await reviewDraft(turn, draft)
    const initial = deliveredProgress(turn, [draft])
    assert.equal(initial?.items[0]?.status, "completed")
    draft.document = page(937451)
    const restored = deliveredProgress(turn, [draft])
    assert.equal(restored?.items[0]?.status, "in_progress")
    assert.equal(restored?.interrupted, true)
    assert.doesNotMatch(JSON.stringify({ events, initial, restored }), /918273|123456|937451|private-|SELECT|[0-9a-f]{64}/)
})


test("B35 only identical rendering inputs may skip expanding a wide edit", () => {
    const current = document(cards)
    assert.ok(sameEffectInputs(current, document(cards.map(c => ({ ...c, title: "改名" })))))
    assert.ok(!sameEffectInputs(current, document(cards.map(c => ({ ...c, period: day(0) })))))
    assert.ok(!sameEffectInputs(current, document(cards, { ...query, sql: query.sql + " LIMIT 1" })))
    assert.ok(!sameEffectInputs(document([metric]), document([{ ...metric, kpi: { target: 42 } }])))
})
