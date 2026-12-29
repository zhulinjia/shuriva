import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { openDialogue } from "../../server/ai/dialogue.js"
import { DialogueReferences } from "../../server/ai/dialogue-references.js"
import { prepareSources, type GenerationSources } from "../../server/ai/generation-sources.js"
import { PLAN_BYTES } from "../../server/ai/model-budget.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { conversationTools } from "../../server/ai/tools/conversation.js"
import { modelHistory } from "../../server/ai/turn-context.js"
import { historyItems, metadataRead } from "../../server/ai/turn-reads.js"
import { taskProgressSchema, type TaskProgress } from "../../shared/schemas/task-progress.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { assistantInput, fixturePrepareRead, fixtureSchema, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"

const id = randomUUID()
const conversationId = randomUUID()
const name = "read_task_progress"
const sources = (fields = ["amount", "cost"]): GenerationSources => ({
    getPublic: () => ({ id, name: "销售", engine: "sqlite" }),
    describe: async () => fixtureSchema({ warnings: [], tables: [
        { name: "orders", columns: fields.map(name => ({ name, type: "INTEGER" })) },
    ] }),
    isScopeCurrent: () => true,
    prepareRead: fixturePrepareRead,
})
const scope = (fields?: string[]) => prepareSources(sources(fields), new Set([id]), new AbortController().signal)
const input = (dialogueRef?: string, current?: WorkspaceDocument, instruction = "继续最后一项") => ({
    ...assistantInput({ instruction, datasourceIds: [id], current }), conversationId, dialogueRef,
})
const draft = workspaceDocumentSchema.parse({
    version: 2, title: "明细", queries: [{ operation: queryOperation, id: "q", datasourceId: id,
        table: "orders", fields: ["amount"], sql: "SELECT amount FROM orders" }],
    components: [{ id: "ordersList", type: "table", title: "订单", queryId: "q" }],
})
const report = taskProgressSchema.parse({ items: Array.from({ length: 40 }, (_, i) => ({
    id: "项目" + String(i).padStart(2, "0") + "甲".repeat(60),
    requirement: String(i).padStart(2, "0") + "乙".repeat(198),
    status: "needs_input", reason: "丙".repeat(200), suggestion: "丁".repeat(200),
})) })
const read = { sources: [], getDataset: () => undefined }
const answer = [{ kind: "text" as const, text: "等待说明", refs: [] }]
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

async function seeded(progress: TaskProgress, document?: WorkspaceDocument, followUps = 0) {
    const refs = new DialogueReferences()
    const original = await scope()
    const open = (ref?: string, instruction?: string) =>
        openDialogue(refs, turnOptions.session, input(ref, undefined, instruction), original)
    let ref = open(undefined, "初始目标").finish(document ? [{ kind: "draft", mode: "create", document }] : answer,
        undefined, { taskProgress: progress })
    for (let i = 0; i < followUps; i++) ref = open(ref, "补充" + i + "，" + "说明".repeat(210)).finish(answer)
    assert.ok(ref)
    return { refs, ref, resume(current = document, source = original) {
        return openDialogue(refs, turnOptions.session, input(ref, current), source, undefined, undefined, current)
    } }
}

test("a maximal checklist keeps a bounded ordered index even when 40 short descriptions overflow the default budget", async () => {
    const { resume } = await seeded(report)
    const { context } = resume()
    const brief = report.items.map(({ id, requirement, status }) => ({ id, requirement, status }))
    assert.ok(bytes(brief) > PLAN_BYTES / 4)
    const history = modelHistory(context, PLAN_BYTES)
    assert.deepEqual(history.taskProgressPage, { total: 40, cursor: 0 })
    assert.deepEqual(history.taskProgress?.items.map(({ id, status }) => ({ id, status })),
        report.items.map(({ id, status }) => ({ id, status })))
    assert.doesNotMatch(JSON.stringify(history), /乙|丙|丁/)
    assert.deepEqual(context.taskProgress, report)
    for (const limit of [512, 8192, PLAN_BYTES]) {
        const { taskProgress, taskProgressPage } = modelHistory(context, limit)
        assert.ok(bytes({ taskProgress, taskProgressPage }) <= limit / 4)
        assert.equal(taskProgressPage?.total, 40)
    }
    assert.equal(taskProgressSchema.safeParse({ items: [...report.items, { id: "extra", requirement: "额外", status: "pending" }] }).success, false)
    const short = (await seeded({ items: [report.items[0]!] })).resume()
    assert.equal(modelHistory(short.context, PLAN_BYTES).taskProgressPage, undefined)
    assert.ok(!conversationTools(short, 4096).some(tool => tool.name === name))
})

test("B34 a stalled progress lookup cannot be described as reading the database schema", async () => {
    const { refs, ref } = await seeded(report)
    let explanations = 0
    const assistant = new WorkspaceAssistant(sources(), () => ({
        async request(prompt, options) {
            if (options.finishMode !== "explanation") return toolCall(name, {})
            assert.equal(++explanations, 1)
            assert.partialDeepStrictEqual(prompt, { completedChecks: [name], readSummary: { executed: 1, cached: 2 } })
            assert.doesNotMatch(JSON.stringify(prompt), /乙|丙|丁|describe_dataset/)
            return { kind: "finish", blocks: [] }
        },
    }), { dialogues: refs })
    const [result] = await assistant.turn(input(ref), turnOptions)
    assert.equal(explanations, 1)
    assert.ok(result?.kind === "question" && !result.modelText && result.blocked === "repeat_read")
    assert.match(result.text, /任务进度/)
    assert.doesNotMatch(result.text, /表结构|字段|查询/)
})

test("71 exchanges and 40 large tasks can be paged in a smaller turn and a deferred page recalled without replaying the tool", async () => {
    const { refs, ref } = await seeded(report, undefined, 70)
    const limits = { ...defaultAssistantLimits, promptKiB: 48 }
    const received: unknown[] = []
    const pages: number[] = []
    let requests = 0
    let reads = 0
    let recalled = false
    const assistant = new WorkspaceAssistant(sources(), () => ({
        async request(prompt, { tools }) {
            assert.ok(++requests < 16 && bytes(prompt) <= limits.promptKiB * 1024)
            const { results } = prompt as MockContext
            assert.ok(Object.hasOwn(tools, name))
            assert.partialDeepStrictEqual(prompt as object, { taskRevision: 1, historySize: 71,
                taskProgressPage: { total: 40, cursor: 0 } })
            if (!results.length) {
                assert.match(JSON.stringify(prompt), /初始目标/)
                assert.match(JSON.stringify(prompt), /补充69/)
                return toolCall(name, { delivery: { goal: "answer", requirements: [{ requirement: report.items[39]!.requirement }] } })
            }
            assert.partialDeepStrictEqual(prompt as object, { delivery: { requirements: [{ id: report.items[39]!.id }] } })
            if (recalled) {
                assert.partialDeepStrictEqual(results[0]!.data as object, { items: [{ cursor: 0, ...report.items[0] }] })
                return { kind: "finish", blocks: answer }
            }
            const last = results.at(-1)!
            assert.equal(last.tool, name)
            assert.equal(historyItems(name, last.data), undefined)
            const { items, nextCursor } = last.data as { items: object[]; nextCursor?: number }
            assert.ok(items.length > 0)
            pages.push(items.length)
            received.push(...items)
            if (nextCursor !== undefined) return toolCall(name, { cursor: nextCursor })
            assert.deepEqual(results[0]!.data, { deferred: true })
            assert.ok(Object.hasOwn(tools, "recall_results"))
            recalled = true
            return toolCall("recall_results", { refs: [results[0]!.ref] })
        },
    }), { dialogues: refs, limits })
    const [result] = await assistant.turn(input(ref), { ...turnOptions, onToolEvent(event) {
        if (event.tool === name && event.code === "ok") reads++
    } })
    assert.ok(result?.kind === "text" && !result.blocked && recalled)
    assert.ok(pages.length > 2 && reads === pages.length)
    assert.deepEqual(received, report.items.map((task, cursor) => ({ cursor, ...task })))
})

test("an oversized task batch is rejected before reading, then smaller groups and recall retain all selected pages", async () => {
    const { refs, ref } = await seeded(report)
    const limits = { ...defaultAssistantLimits, promptKiB: 48 }
    let requests = 0
    let reads = 0
    const assistant = new WorkspaceAssistant(sources(), () => ({
        async request(prompt, { tools }) {
            assert.ok(++requests <= 7 && bytes(prompt) <= limits.promptKiB * 1024)
            const { results } = prompt as MockContext
            if (requests === 1) return { kind: "metadata", calls: [0, 8, 16, 24, 32].map(cursor =>
                toolCall(name, { cursor, ...(!cursor && { delivery: { goal: "answer", requirements: [{ requirement: "查阅待办" }] } }) })) }
            if (requests === 2) {
                assert.equal(results.length, 0)
                assert.equal(reads, 0)
                assert.match(JSON.stringify(prompt), /分次读取/)
                return toolCall(name, { cursor: 0 })
            }
            if (requests <= 4) {
                assert.equal(results.length, requests === 3 ? 1 : 3)
                for (const item of results.slice(-2)) assert.ok("items" in (item.data as object))
                const start = requests === 3 ? 8 : 24
                return { kind: "metadata", calls: [start, start + 8].map(cursor => toolCall(name, { cursor })) }
            }
            assert.equal(results.length, 5)
            if (requests === 5) {
                for (const item of results.slice(-2)) assert.ok("items" in (item.data as object))
                assert.ok(Object.hasOwn(tools, "recall_results"))
                assert.deepEqual(results[0]!.data, { deferred: true })
                return toolCall("recall_results", { refs: results.slice(0, 3).map(item => item.ref) })
            }
            if (requests === 6) {
                assert.match(JSON.stringify(prompt), /分次取回/)
                return toolCall("recall_results", { refs: [results[0]!.ref] })
            }
            assert.doesNotMatch(JSON.stringify(prompt), /分次取回/)
            assert.partialDeepStrictEqual(results[0]!.data as object, { items: [{ cursor: 0, ...report.items[0] }] })
            return { kind: "finish", blocks: answer }
        },
    }), { dialogues: refs, limits })
    const [result] = await assistant.turn(input(ref), { ...turnOptions, onToolEvent(event) {
        if (event.tool === name && event.code === "ok") reads++
    } })
    assert.equal(requests, 7)
    assert.equal(reads, 5)
    assert.ok(result?.kind === "text" && !result.blocked)
})

test("the last allowed page still leaves a compact answer step without reopening tools", async () => {
    const { refs, ref } = await seeded(report)
    const limits = { ...defaultAssistantLimits, promptKiB: 48, toolCalls: 3 }
    let requests = 0
    const assistant = new WorkspaceAssistant(sources(), () => ({
        async request(prompt, { tools }) {
            assert.ok(++requests <= 4 && bytes(prompt) <= limits.promptKiB * 1024)
            const { results } = prompt as MockContext
            assert.equal(results.length, requests - 1)
            if (requests === 1) return toolCall(name, { delivery: { goal: "answer", requirements: [{ requirement: "核对待办" }] } })
            const page = results.at(-1)!.data as { items: unknown[]; nextCursor: number }
            assert.ok(page.items.length && page.nextCursor)
            if (requests <= 3) return toolCall(name, { cursor: page.nextCursor })
            assert.deepEqual(results[0]!.data, { deferred: true })
            assert.deepEqual(Object.keys(tools), [])
            return { kind: "finish", blocks: answer }
        },
    }), { dialogues: refs, limits })
    const [result] = await assistant.turn(input(ref), turnOptions)
    assert.equal(requests, 4)
    assert.ok(result?.kind === "text" && !result.blocked && result.text === answer[0]!.text)
})

test("single oversized task fragments reconstruct exactly, with distinct validated lookup keys and no search channel", async () => {
    const special = { ...report.items[39]!, suggestion: '换行\n😀"'.repeat(30) }
    const { resume } = await seeded({ items: [...report.items.slice(0, 39), special] })
    const tool = conversationTools(resume(), 512, true).find(t => t.name === name)!
    const keys = new Set<string>()
    let json = ""
    let offset = 0
    for (;;) {
        const args = { cursor: 39, offset }
        const key = metadataRead(name, args)!.key
        assert.ok(!keys.has(key))
        keys.add(key)
        const result = tool.execute(args, read)
        assert.ok(result.ok && bytes(result) <= 512)
        const { items, nextCursor, nextOffset } = result.data as { items: { fragment: string }[]; nextCursor?: number; nextOffset?: number }
        json += items[0]!.fragment
        if (!nextOffset) {
            assert.equal(nextCursor, undefined)
            break
        }
        assert.ok(nextOffset > offset && nextCursor === 39)
        offset = nextOffset
    }
    assert.deepEqual(JSON.parse(json), { cursor: 39, ...special })
    assert.deepEqual(tool.execute({ cursor: 40 }, read), { ok: true, data: { items: [] } })
    assert.equal(tool.execute({ cursor: 39, offset: json.length }, read).ok, false)
    assert.equal(metadataRead(name, {})?.key, metadataRead(name, { cursor: 0, offset: 0 })?.key)
    for (const args of [{ search: "甲" }, { offset: -1 }, { cursor: 0.5 }, { revision: 1 }])
        assert.throws(() => metadataRead(name, args))
})

const done = { id: "verified", status: "completed" as const, requirement: "已授权的订单明细", componentIds: ["ordersList"] }
const proof = { componentId: "ordersList", kind: "column" as const, field: "amount", queryId: "q" }
const mixed = taskProgressSchema.parse({ items: [{ ...done, evidence: [proof] },
    { ...report.items[1], dependsOn: [done.id] }, ...report.items.slice(2)] })

test("pages respect the current scope, preserve redacted positions and drop obsolete proofs and dependencies", async () => {
    const { resume } = await seeded(mixed, draft)
    const page = (view: ReturnType<typeof resume>) => conversationTools(view, 8192, true).find(t => t.name === name)
    assert.equal(page(resume(draft, await scope(["amount"]))), undefined)
    const renamed = resume({ ...draft, title: "已手动修改" })
    assert.equal(modelHistory(renamed.context, PLAN_BYTES).taskProgressNeedsReview, undefined)
    assert.match(JSON.stringify(page(renamed)!.execute({}, read)), /evidence/)
    const changed = resume({ ...draft, queries: [{ ...draft.queries[0]!, sql: "SELECT amount + 1 AS amount FROM orders" }] })
    assert.equal(modelHistory(changed.context, PLAN_BYTES).taskProgressNeedsReview, true)
    assert.doesNotMatch(JSON.stringify(page(changed)!.execute({}, read)), /evidence/)
    const removed = resume({ ...draft, components: [{ ...draft.components[0]!, id: "replacement" }] })
    const result = page(removed)!.execute({}, read)
    assert.ok(result.ok)
    assert.partialDeepStrictEqual(result.data as object, { items: [{ cursor: 0, redacted: true }, { cursor: 1, id: mixed.items[1]!.id }] })
    assert.doesNotMatch(JSON.stringify(result), /verified|订单明细|dependsOn|ordersList/)
    const restricted = (await seeded({ ...mixed, privateContext: true }, draft)).resume()
    assert.equal(page(restricted), undefined)
})

for (const changed of [true, false]) test(`a task index cannot authorize completion or replace verified evidence (modified=${changed})`, async () => {
    const { refs, ref } = await seeded(mixed, draft)
    const document = changed ? { ...draft, queries: [{ ...draft.queries[0]!, sql: "SELECT amount + 1 AS amount FROM orders" }] } : draft
    const skipped = mixed.items.slice(1).map(({ id, requirement }) => ({ id, requirement, status: "skipped" }))
    let calls = 0
    const assistant = new WorkspaceAssistant(sources(), () => ({
        async request(prompt) {
            assert.partialDeepStrictEqual(prompt as object, { taskRevision: 1, taskProgressPage: { total: 40 } })
            const { taskProgress } = prompt as { taskProgress: TaskProgress }
            assert.equal(taskProgress.items[0]?.componentIds, undefined)
            if (++calls === 1) return { kind: "finish", blocks: answer, taskProgress: { items: [done, ...skipped] } }
            assert.ok(changed && calls === 2)
            assert.match(JSON.stringify(prompt), /invalid_reference/)
            return { kind: "finish", blocks: answer, taskProgress: { items: [
                { id: done.id, requirement: done.requirement, status: "pending" }, ...skipped,
            ] } }
        },
    }), { dialogues: refs })
    let submitted: TaskProgress | undefined
    await assistant.turn(input(ref, document, "其余事项跳过"), { ...turnOptions, onFeedback(feedback) { submitted = feedback.taskProgress } })
    assert.equal(calls, changed ? 2 : 1)
    assert.equal(submitted?.items.length, 40)
    assert.equal(submitted.items[0]?.status, changed ? "pending" : "completed")
    assert.deepEqual(submitted.items[0]?.evidence, changed ? undefined : [proof])
})
