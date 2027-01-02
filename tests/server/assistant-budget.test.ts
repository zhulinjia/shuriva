import assert from "node:assert/strict"
import test from "node:test"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { TurnBudget } from "../../server/ai/model-budget.js"
import { TurnReads } from "../../server/ai/turn-reads.js"

test("only an unsent attempt can return its slot, and a hard rejection does not charge bytes or tokens", () => {
    const budget = new TurnBudget({ ...defaultAssistantLimits, modelRequests: 2, promptKiB: 1, requestKiB: 2,
        inputTokens: 1800, outputTokens: 900 })
    assert.throws(() => budget.begin({ input: "汉".repeat(512) }), { reason: "ai_context_too_large" })
    assert.equal(budget.remainingRequests, 2)
    const cancel = budget.begin({})
    assert.equal(budget.requestIssue(2049), "bytes")
    assert.equal(budget.requestIssue(1801), "inputTokens")
    assert.equal(budget.requestIssue(1800), undefined)
    cancel()
    cancel()
    assert.equal(budget.remainingRequests, 2)
    const committed = budget.begin({})
    budget.reserve(1200)
    committed()
    assert.equal(budget.remainingRequests, 1)
    assert.equal(budget.remainingInputBytes, 600)
    assert.equal(budget.remainingOutputTokens, 0)
    budget.tokens({ inputTokens: 200, outputTokens: 100 })
    assert.equal(budget.remainingInputBytes, 848)
    assert.equal(budget.remainingOutputTokens, 800)
    const refused = budget.begin({})
    assert.throws(() => budget.reserve(849), { reason: "ai_tool_budget_exhausted" })
    assert.equal(budget.remainingRequests, 1)
    assert.equal(budget.remainingInputBytes, 848)
    assert.equal(budget.remainingOutputTokens, 800)
    budget.begin({})
    refused()
    assert.equal(budget.remainingRequests, 0)
    budget.reserve(848)
    assert.equal(budget.remainingBytes, 0)
    assert.deepEqual(budget.usage, { requests: 2, bytes: 2048, repair: "none" })
    assert.throws(() => budget.begin({}), { reason: "ai_tool_budget_exhausted" })
})

test("progress warns before an expensive next read without reserving a separate review", () => {
    const budget = new TurnBudget({ ...defaultAssistantLimits, modelRequests: 3, requestKiB: 3 })
    const reads = new TurnReads()
    budget.begin({})
    budget.reserve(1024)
    assert.equal(budget.shouldDeliver(), false)
    const progress = reads.prompt(budget, 5, { accepted: false, correcting: false, canDiscuss: false })
    assert.equal(progress?.progress.remainingRequests, 2)
    assert.equal(progress?.progress.reserveForCorrection, true)
    assert.ok(!Object.hasOwn(progress!.progress, "reserveForReview"))
    budget.begin({})
    budget.reserve(512)
    const last = reads.prompt(budget, 4, { accepted: false, correcting: false, canDiscuss: true })
    assert.match(last!.instructionOnReuse!, /最后一次请求/)
    assert.equal(budget.remainingRequests, 1)
    assert.equal(budget.requestIssue(1536), undefined)

    const expensive = new TurnBudget({ ...defaultAssistantLimits, requestKiB: 3 })
    expensive.begin({})
    expensive.reserve(1025)
    assert.equal(expensive.shouldDeliver(), true)
    assert.equal(expensive.requestIssue(2047), undefined)
})

test("an expensive recent request warns early without withholding the remaining bytes", () => {
    const budget = new TurnBudget({ ...defaultAssistantLimits, requestKiB: 10 })
    budget.begin({})
    budget.reserve(1024)
    budget.begin({})
    budget.reserve(4096)
    assert.equal(budget.estimatedRequestBytes, 4096)
    assert.deepEqual(budget.decisionRoom(), { affordable: 1, delivery: 1 })
    assert.equal(budget.shouldDeliver(), true)
    assert.equal(budget.requestIssue(5120), undefined)
    budget.begin({})
    budget.reserve(5120)
    assert.equal(budget.remainingBytes, 0)
})

test("room for a correction is advisory and respects a disabled repair budget", () => {
    for (const repairs of [0, 1]) {
        const budget = new TurnBudget({ ...defaultAssistantLimits, modelRequests: 3, repairs })
        budget.begin({})
        budget.reserve(512)
        const hint = new TurnReads().prompt(budget, 4, {
            accepted: false, correcting: false, canDiscuss: true,
        })
        assert.equal(!!hint?.progress.reserveForCorrection, repairs === 1)
        assert.equal(budget.remainingRequests, 2)
        assert.equal(budget.usage.repair, "none")
    }
})

test("restoring a compacted page retains reuse feedback and only non-empty evidence can advance the batch", () => {
    const reads = new TurnReads()
    const prior = { tool: "describe_dataset" as const, ref: "r2" }
    reads.reuse(prior, 2, false, true)
    assert.deepEqual(reads.complete(), { advanced: true, reused: [{ ...prior, cached: true, detail: "restored", callIndex: 2 }] })
    reads.reuse(prior)
    assert.equal(reads.complete().advanced, false)
    reads.reuse({ ...prior, emptyPage: true }, 0, false, true)
    reads.reuse({ ...prior, miss: true }, 1, true, true)
    assert.equal(reads.complete().advanced, false)
})
