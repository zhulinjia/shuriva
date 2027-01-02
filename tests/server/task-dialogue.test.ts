import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { assistantTurnSchema, type AssistantBlock, type AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import { hasRemainingTasks, taskProgressSchema, taskReportSchema } from "../../shared/schemas/task-progress.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { openDialogue } from "../../server/ai/dialogue.js"
import { DialogueReferences } from "../../server/ai/dialogue-references.js"
import { prepareSources, type GenerationSources } from "../../server/ai/generation-sources.js"
import { recordProgress } from "../../server/ai/task-delivery.js"
import { withheldTasks } from "../../server/ai/task-constraints.js"
import { submitProgress } from "../../server/ai/progress-submission.js"
import { protectContext } from "../../server/ai/turn-privacy.js"
import type { Turn } from "../../server/ai/turn-state.js"
import { assistantInput, fixturePrepareRead, fixtureSchema } from "../fixtures/assistant-input.js"

const id = randomUUID()
const conversationId = randomUUID()
const progress = taskProgressSchema.parse({ items: [
    { id: "a", requirement: "检查订单明细", status: "pending" },
    { id: "b", requirement: "计算利润", status: "needs_input", reason: "缺少成本", suggestion: "请补充成本口径" },
    { id: "c", requirement: "推送日报", status: "skipped" },
] })
const draft = workspaceDocumentSchema.parse({
    version: 3, title: "订单管理", queries: [{ operation: queryOperation, id: "q", datasourceId: id, table: "orders",
        fields: ["amount"], sql: "SELECT amount FROM orders" }],
    components: [{ id: "ordersList", type: "table", title: "订单列表", queryId: "q" }],
})
const block: AssistantBlock = { kind: "draft", mode: "create", document: draft }
const instruction = "创建订单列表并显示利润，暂时跳过推送日报"
function input(ref?: string, current?: WorkspaceDocument): AssistantTurn {
    return { ...assistantInput({ instruction: ref ? "成本已经补充，继续" : instruction, datasourceIds: [id], current }),
        dialogueRef: ref, conversationId }
}

function source({ tables = ["orders"], fields = ["amount"], version = 1, values = false, connection = "local" } = {}): GenerationSources {
    return {
        getPublic: key => ({ id: key, name: key, engine: "sqlite" }),
        connectionStamp: () => connection,
        describe: async () => {
            const schema = fixtureSchema({ warnings: [], tables: tables.map(name =>
                ({ name, columns: fields.map(field => ({ name: field, type: "INTEGER" })) })) })
            schema.preferences.revision = version
            schema.preferences.access.tables[0]!.columns[0]!.allowAiValues = values
            return schema
        },
        isScopeCurrent: () => true, prepareRead: fixturePrepareRead,
    }
}
const signal = new AbortController().signal
function load(options?: Parameters<typeof source>[0], ids: string[] = [id]) {
    return prepareSources(source(options), new Set(ids), signal)
}

test("withheld atomic tasks require a visible user anchor, unchanged scope and an explicit continuation", async () => {
    const refs = new DialogueReferences()
    const scope = await load()
    const delivery = { goal: "create", allOrNothing: true } as const
    const atomic = withheldTasks({ delivery } as Turn, progress)!
    assert.equal(atomic.report?.items[0]?.status, "pending")
    assert.doesNotMatch(JSON.stringify(atomic), /ordersList|componentIds|evidence/)
    const first = openDialogue(refs, "user", input(), scope)
    const ref = first.finish([], undefined, { atomic })
    const next = openDialogue(refs, "user", input(ref), scope)
    const context = next.context
    assert.deepEqual(context.taskConstraints, { goal: "create", allOrNothing: true })
    const again = next.finish([], undefined, { taskProgress: progress })
    assert.deepEqual(openDialogue(refs, "user", input(again), scope).context.taskConstraints, context.taskConstraints)
    assert.equal(openDialogue(refs, "user", input(ref), await load({ version: 2 })).context.taskConstraints, undefined)
    assert.equal(openDialogue(refs, "user", input(ref, draft), scope).context.taskConstraints, undefined)
    assert.equal(openDialogue(refs, "user", { ...input(ref), conversationId: randomUUID() }, scope).context.taskConstraints, undefined)
    assert.equal(withheldTasks({ delivery, privateContext: true } as Turn, progress), undefined)
    const interrupted = withheldTasks({ delivery } as Turn)!
    assert.equal(interrupted.report, undefined)
    const anchor = openDialogue(refs, "user", input(), scope).finish([], undefined, { atomic: interrupted })
    assert.deepEqual(openDialogue(refs, "user", input(anchor), scope).context.taskConstraints, context.taskConstraints)
})

test("only a checked draft may replace open reminders and it cannot restart a held task", () => {
    const prior = taskProgressSchema.parse({ items: [
        { id: "a", requirement: "订单", status: "pending" },
        { id: "b", requirement: "统计", status: "paused", dependsOn: ["a"] },
        { id: "c", requirement: "图表", status: "cancelled" },
    ] })
    const turn = { taskProgress: prior } as Turn
    const change = { items: [{ id: "a", status: "in_progress" }] }
    assert.deepEqual(submitProgress(turn, change, true).report?.items.map(i => i.status), ["in_progress", "paused", "cancelled"])
    assert.ok(submitProgress(turn, { items: [] }, true).validation?.length)
    assert.ok(submitProgress(turn, { items: [] }).validation?.length)
    const active = { taskProgress: prior, candidates: { accepted: {} } } as unknown as Turn
    const cleared = submitProgress(active, { items: [] })
    assert.deepEqual(cleared.report?.items.map(i => i.status), ["paused", "cancelled"])
    assert.deepEqual(cleared.report?.items[0]?.dependsOn, [])
    for (const item of [
        { id: "b", status: "in_progress" }, { id: "c", status: "pending" },
        { id: "a", requirement: "换个需求", status: "pending" }, { id: "d", status: "pending" },
        { id: "a", status: "completed" }, { id: "a", status: "pending", componentIds: ["ordersList"] },
    ]) assert.ok(submitProgress(active, { items: [item] }).validation?.length)
    assert.deepEqual(prior.items[1]?.dependsOn, ["a"])
    const partial = { candidates: active.candidates, priorTaskProgress: { items: [{ redacted: true }, ...prior.items.slice(1)] } } as unknown as Turn
    assert.ok(submitProgress(partial, { items: [{ id: "b", requirement: "统计", status: "pending" }] }).validation)
    assert.deepEqual(submitProgress(partial, { items: [] }).report?.items.map(i => i.status), ["paused", "cancelled"])
})

test("task dependencies are references within the same acyclic plan, and pausing or cancelling does not complete work", () => {
    const a = { id: "a", requirement: "明细", status: "paused" }
    const b = { id: "b", requirement: "样式", status: "cancelled", dependsOn: ["a"] }
    const report = taskReportSchema.parse({ items: [b, a] })
    assert.equal(hasRemainingTasks(report), false)
    assert.ok(hasRemainingTasks(taskReportSchema.parse({ items: [b, { ...a, status: "in_progress" }] })))
    for (const dependsOn of [["a"], ["b"], ["invalid"], ["b", "b"]]) {
        assert.equal(taskReportSchema.safeParse({ items: [{ ...a, dependsOn }, b] }).success, false)
    }
    const component = { ...progress.items[0], evidence: [{ kind: "component", componentId: "other" }] }
    assert.equal(taskReportSchema.safeParse({ items: [component] }).success, false)
    assert.equal(taskReportSchema.safeParse({ items: [a], revision: 101 }).success, false)
})

test("SQL and consultation preserve the sealed plan, and a later update advances only that conversation branch", async () => {
    const refs = new DialogueReferences()
    const scope = await load()
    const open = (ref?: string, visible = draft) =>
        openDialogue(refs, "user", input(ref, visible), scope, undefined, undefined, visible)
    const prior = taskProgressSchema.parse({ items: [
        progress.items[0],
        { id: "b", requirement: "统计收款金额", status: "paused", dependsOn: ["a"] },
        { id: "c", requirement: "自动提醒", status: "cancelled" },
    ] })
    const ref = open().finish([block], undefined, { taskProgress: prior })
    assert.ok(ref)
    assert.equal(open(ref).context.taskRevision, 1)
    const query = open(ref).finish([{ kind: "sql", sourceId: id, table: "orders", operation: "select",
        sql: "SELECT amount FROM orders", text: "查询已准备好。" }], undefined, { taskProgress: progress })
    assert.ok(query)
    assert.deepEqual(open(query).context.taskProgress, prior)
    const consultation = openDialogue(refs, "user", {
        ...input(query), consultation: true, instruction: "解释刚才的查询",
    }, scope)
    assert.equal(consultation.context.taskProgress, undefined)
    const next = consultation.finish([{ kind: "text", text: "查询说明。", refs: [] }], undefined, { taskProgress: progress })
    assert.ok(next)
    assert.equal(open(next).context.taskRevision, 1)
    assert.deepEqual(open(next).context.taskProgress, prior)
    const manual = open(next, { ...draft, title: "用户新标题" }).context
    assert.equal(manual.taskProgressNeedsReview, true)
    assert.deepEqual(manual.taskProgress?.items[0], prior.items[0])
    assert.deepEqual(manual.taskProgress?.items[1]?.dependsOn, ["a"])
    const resumed = taskProgressSchema.parse({ items: [prior.items[0], { ...prior.items[1], status: "in_progress" }, prior.items[2]] })
    const updated = open(next).finish([{ kind: "text", text: "继续统计。", refs: [] }], undefined, { taskProgress: resumed })
    assert.ok(updated)
    assert.equal(open(updated).context.taskRevision, 2)
    assert.deepEqual(open(updated).context.taskProgress, resumed)
    assert.equal(open(ref).context.taskRevision, 1)
    assert.deepEqual(open(ref).context.taskProgress, prior)
})

test("an empty checked snapshot clears only this branch and cannot be supplied by the browser", async () => {
    const refs = new DialogueReferences()
    const scope = await load()
    const first = openDialogue(refs, "user", input(), scope).finish([block], undefined, { taskProgress: progress })
    const resume = (ref?: string) => openDialogue(refs, "user", input(ref, draft), scope, undefined, undefined, draft)
    const cleared = resume(first).finish([{ ...block, mode: "edit" }], undefined, { taskProgress: { items: [] } })
    assert.equal(resume(cleared).context.taskProgress, undefined)
    assert.deepEqual(resume(first).context.taskProgress, progress)
    assert.ok(!assistantTurnSchema.safeParse({ ...input(first, draft), taskProgress: progress }).success)
})

test("a report is scoped to this session, conversation, workspace and visible components, even after manual changes", async () => {
    const refs = new DialogueReferences()
    const scope = await load()
    const editor = { kind: "saved" as const, workspaceId: randomUUID(), revision: 1, localRevision: 0, document: draft }
    const current = { ...input(undefined, draft), editor }
    const ref = openDialogue(refs, "user", current, scope, undefined, draft, draft)
        .finish([{ ...block, mode: "edit" }], undefined, { taskProgress: progress })
    assert.ok(ref)
    const next = { ...current, dialogueRef: ref }
    const resume = (turn: AssistantTurn, session = "user", visible = draft, standalone = false) =>
        openDialogue(refs, session, turn, scope, undefined, draft, visible, standalone)
    assert.deepEqual(resume(next).context.taskProgress, progress)
    assert.equal(resume(next, "other").context.taskProgress, undefined)
    assert.equal(resume({ ...next, conversationId: randomUUID() }).context.taskProgress, undefined)
    assert.equal(resume({ ...next, editor: { ...editor, workspaceId: randomUUID() } }).context.taskProgress, undefined)
    assert.equal(resume({ ...next, editor: { ...editor, targetComponentId: "ordersList" } }).context.taskProgress, undefined)
    assert.equal(resume(next, "user", draft, true).context.taskProgress, undefined)
    const replacement = { ...draft, components: [{ ...draft.components[0]!, id: "updated" }] }
    const removed = resume({ ...next, events: ["declined"], editor: { ...editor, document: replacement } }, "user", replacement).context
    assert.equal(removed.taskProgressNeedsReview, true)
    assert.deepEqual(removed.taskProgress?.items, progress.items)
    assert.doesNotMatch(JSON.stringify(removed.taskProgress), /ordersList/)
    const nested = workspaceDocumentSchema.parse({ ...draft, queries: [...draft.queries, { ...draft.queries[0], id: "total" }], components: [
        { id: "sales", type: "metric", title: "销售额", queryId: "total", field: "amount" },
        { ...draft.components[0], subview: { ownerId: "sales", event: "inspect", mode: "drawer", title: "明细" } },
    ] })
    const moved = resume({ ...next, editor: { ...editor, document: nested } }, "user", nested).context
    assert.deepEqual(moved.taskProgress?.items, removed.taskProgress?.items)
    assert.equal(moved.taskProgressNeedsReview, true)
    const renamed = { ...draft, title: "我改过的标题" }
    const changed = resume({ ...next, editor: { ...editor, document: renamed } }, "user", renamed)
    assert.deepEqual(changed.context.taskProgress, progress)
    assert.equal(changed.context.taskProgressNeedsReview, true)
    const updated = { ...progress, items: [progress.items[2]!] }
    const later = changed.finish([{ kind: "text", text: "保留现状", refs: [] }], undefined, { taskProgress: updated })
    assert.deepEqual(resume({ ...next, dialogueRef: later }).context.taskProgress, updated)
})

test("new authorized sources, fields, tables or permissions allow review, while narrowing or replacing the source never does", async () => {
    const refs = new DialogueReferences()
    const start = async (values = false) => openDialogue(refs, "user", input(), await load({ values }))
        .finish([block, { kind: "text", refs: [], text: "old-model-reply" }], undefined, { taskProgress: progress })
    const ref = await start()
    const resume = async (options: Parameters<typeof source>[0], ids: string[] = [id], prior = ref) =>
        openDialogue(refs, "user", { ...input(prior, draft), datasourceIds: ids }, await load(options, ids), undefined, undefined, draft).context
    for (const context of [
        await resume({ version: 2, fields: ["amount", "cost"] }),
        await resume({ version: 2, tables: ["orders", "costs"] }),
        await resume({ version: 2, values: true }),
        await resume({}, [id, randomUUID()]),
    ]) {
        assert.equal(context.taskProgressNeedsReview, true)
        assert.deepEqual(context.taskProgress, progress)
        assert.doesNotMatch(JSON.stringify(context), /old-model-reply/)
    }
    const expanded = { version: 2, tables: ["orders", "costs"] }
    assert.equal((await resume({ ...expanded, connection: "replaced" })).taskProgress, undefined)
    assert.equal((await resume({ ...expanded, fields: ["email"] })).taskProgress, undefined)
    assert.equal((await resume(expanded, [id], await start(true))).taskProgress, undefined)
    assert.equal((await resume({}, [randomUUID()])).taskProgress, undefined)
})

test("a newly saved table description can unblock a task without carrying forward unrelated answers", async () => {
    const refs = new DialogueReferences()
    const scope = await load()
    const ref = openDialogue(refs, "user", input(), scope)
        .finish([block, { kind: "text", refs: [], text: "previous-answer" }], undefined, { taskProgress: progress })
    const current = source({ version: 2 })
    const schema = await current.describe(id)
    schema.preferences.tables = [{ name: "orders", description: "本次新增说明", columns: [] }]
    const changed = await prepareSources({ ...current, describe: async () => schema }, new Set([id]), signal)
    const context = openDialogue(refs, "user", input(ref, draft), changed, undefined, undefined, draft).context
    assert.equal(context.taskProgressNeedsReview, true)
    assert.deepEqual(context.taskProgress, progress)
    assert.doesNotMatch(JSON.stringify(context), /previous-answer/)
})

test("private progress and protected values are never sealed or replayed, even after removing a control", async () => {
    const refs = new DialogueReferences()
    const scope = await load()
    const marker = "private-charge"
    const report = { items: [{ id: "private", requirement: marker, status: "pending" as const }] }
    const initial = openDialogue(refs, "user", input(), scope)
    for (const info of [{ privateContext: true, taskProgress: report }, { taskProgress: { ...report, privateContext: true as const } }]) {
        const privateRef = initial.finish([block], undefined, info)
        assert.ok(privateRef)
        assert.doesNotMatch(JSON.stringify(refs.read("user", privateRef).dialogue!), /private-charge/)
    }
    const ref = initial.finish([block], undefined, { taskProgress: report })
    const protectedDraft = workspaceDocumentSchema.parse({ ...draft, components: [{ ...draft.components[0],
        controls: [{ id: "control", field: "amount", valueType: "text", operator: "eq", label: "筛选", defaultValue: marker }],
    }] })
    const active = openDialogue(refs, "user", input(ref, protectedDraft), scope, undefined, undefined, protectedDraft)
    assert.equal(active.context.taskProgress, undefined)
    const cleaned = active.finish([{ kind: "text", refs: [], text: "已收到" }], undefined, { taskProgress: report })
    assert.ok(cleaned)
    assert.doesNotMatch(JSON.stringify(refs.read("user", cleaned).dialogue!), /private-charge/)
    assert.equal(openDialogue(refs, "user", input(cleaned, draft), scope, undefined, undefined, draft).context.taskProgress, undefined)
})

test("group text and probe results cannot hide other public requirements or change their numbering", async () => {
    const refs = new DialogueReferences()
    const scope = await load()
    const document = workspaceDocumentSchema.parse({ ...draft, components: [{ ...draft.components[0],
        columns: [{ field: "amount", group: "受保护标签" }],
    }] })
    const publicTaskProgress = taskProgressSchema.parse({ items: [
        { ...progress.items[0], id: "1", reason: "受保护标签" },
        { ...progress.items[0], id: "2", requirement: "展示受保护标签" },
        { ...progress.items[1], id: "3" },
    ] })
    const secret = { items: [{ id: "x", requirement: "probe-private-answer", status: "pending" as const }] }
    const turn = {} as Turn
    recordProgress(turn, publicTaskProgress, "update")
    protectContext(turn)
    for (const source of ["update", "draft", "finish", "checkpoint"] as const) {
        recordProgress(turn, secret, source)
        assert.equal(turn.publicTaskProgress, publicTaskProgress)
        assert.equal(turn.taskProgress?.items, secret.items)
    }
    assert.equal(turn.taskProgress?.interrupted, true)
    for (const info of [{ taskProgress: publicTaskProgress }, turn]) {
        const initial = openDialogue(refs, "user", input(), scope)
        const ref = initial.finish([{ ...block, document }], undefined, info)
        assert.ok(ref)
        assert.doesNotMatch(JSON.stringify(refs.read("user", ref).dialogue!), /受保护标签|probe-private-answer/)
        const context = openDialogue(refs, "user", input(ref, document), scope, undefined, undefined, document).context
        assert.equal(context.taskProgressNeedsReview, true)
        assert.deepEqual(context.taskProgress?.items, [
            { id: "1", status: "pending", requirement: "检查订单明细", redacted: true },
            { redacted: true },
            { ...progress.items[1], id: "3" },
        ])
    }
})
