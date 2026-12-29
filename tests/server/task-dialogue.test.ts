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
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { recordProgress, reportIssues } from "../../server/ai/task-delivery.js"
import { protectContext } from "../../server/ai/turn-privacy.js"
import type { Turn } from "../../server/ai/turn-state.js"
import { assistantInput, fixturePrepareRead, fixtureSchema, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const id = randomUUID()
const conversationId = randomUUID()
const target = { sourceId: id, tableName: "orders" }
const progress = taskProgressSchema.parse({ items: [
    { id: "a", requirement: "订单明细", status: "completed", componentIds: ["ordersList"] },
    { id: "b", requirement: "计算利润", status: "needs_input", reason: "缺少成本", suggestion: "请补充成本口径" },
    { id: "c", requirement: "推送日报", status: "skipped" },
] })
const draft = workspaceDocumentSchema.parse({
    version: 2, title: "订单管理", queries: [{ operation: queryOperation, id: "q", datasourceId: id, table: "orders",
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
        { ...progress.items[0], evidence: [{ componentId: "ordersList", kind: "column", field: "amount", queryId: "q" }] },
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
    assert.equal(manual.taskProgressNeedsReview, undefined)
    assert.deepEqual(manual.taskProgress?.items[0]?.evidence, prior.items[0]?.evidence)
    assert.deepEqual(manual.taskProgress?.items[1]?.dependsOn, ["a"])
    const resumed = taskProgressSchema.parse({ items: [prior.items[0], { ...prior.items[1], status: "in_progress" }, prior.items[2]] })
    const updated = open(next).finish([{ kind: "text", text: "继续统计。", refs: [] }], undefined, { taskProgress: resumed })
    assert.ok(updated)
    assert.equal(open(updated).context.taskRevision, 2)
    assert.deepEqual(open(updated).context.taskProgress, resumed)
    assert.equal(open(ref).context.taskRevision, 1)
    assert.deepEqual(open(ref).context.taskProgress, prior)
})

test("C37–38 field checks preserve unrelated evidence and invalidate only the affected dependency chain", async () => {
    const refs = new DialogueReferences()
    const scope = await load({ fields: ["amount", "cost"] })
    const doc = workspaceDocumentSchema.parse({ ...draft,
        queries: [{ ...draft.queries[0], fields: ["amount", "cost"], sql: "SELECT amount, cost FROM orders" }],
        components: ["first", "second"].map(id => ({ ...draft.components[0], id, columns: [
            { field: "amount", width: 102 }, { field: "cost", width: 103 },
        ] })),
    })
    const complete = (id: string, componentId: string, field: string, dependsOn?: string[]) => ({
        id, requirement: "校对数字格式", status: "completed", ...(dependsOn && { dependsOn }), componentIds: [componentId],
        evidence: [{ kind: "column", componentId, field, queryId: "q" }],
    })
    const report = taskProgressSchema.parse({ items: [complete("a", "first", "amount"),
        complete("b", "first", "cost"), complete("c", "second", "cost", ["a"]), complete("d", "second", "amount")] })
    const ref = openDialogue(refs, "user", input(), scope).finish([{ ...block, document: doc }], undefined, { taskProgress: report })
    const read = (document: WorkspaceDocument, current = scope) =>
        openDialogue(refs, "user", input(ref, document), current, undefined, undefined, document).context
    const changed = structuredClone(doc)
    const first = changed.components[0]!
    assert.equal(first.type, "table")
    first.title = "新标题"
    assert.equal(read(changed).taskProgressNeedsReview, undefined)
    first.columns![0]!.width = 104
    const context = read(changed)
    assert.equal(context.taskProgressNeedsReview, true)
    assert.deepEqual(context.taskProgress?.items.map(i => !!i.evidence), [false, true, false, true])
    assert.doesNotMatch(JSON.stringify(context), /checks|proposalDigest|SELECT/)
    const active = {} as Turn
    active.context = { ...context, instruction, surface: "edit" }
    active.priorTaskProgress = context.taskProgress
    const repeated = { items: report.items.map(({ evidence: _proof, ...item }) => item) }
    assert.deepEqual(reportIssues(active, repeated).map(issue => issue.path), [
        ["taskProgress", "items", 0, "componentIds"], ["taskProgress", "items", 2, "componentIds"],
    ])
    changed.queries[0]!.sql += " ORDER BY amount"
    assert.ok(read(changed).taskProgress?.items.every(i => !i.evidence))
    const expanded = read(doc, await load({ version: 2, fields: ["amount", "cost", "extra"] }))
    assert.ok(expanded.taskProgressNeedsReview && expanded.taskProgress?.items.every(i => !i.evidence))
    assert.equal(read(doc, await load({ version: 2 })).taskProgress, undefined)
})

test("a public task change survives a style edit without exposing protected IDs, dependencies or evidence", async () => {
    const refs = new DialogueReferences()
    const scope = await load()
    const marker = "private-id"
    const before = workspaceDocumentSchema.parse({ ...draft, components: [{ ...draft.components[0],
        columns: [{ field: "amount", group: marker }],
    }] })
    const previous = openDialogue(refs, "user", input(), scope).finish([{ ...block, document: before }], undefined, { taskProgress: progress })
    const next = taskProgressSchema.parse({ items: [
        { id: marker, requirement: "不再使用颜色", status: "cancelled" },
        { ...progress.items[0], id: "next", dependsOn: [marker], evidence: [{ kind: "control", componentId: "ordersList", controlId: marker }] },
    ] })
    const edit = openDialogue(refs, "user", input(previous, before), scope, undefined, undefined, before)
    const ref = edit.finish([{ ...block, mode: "edit" }], undefined, { taskProgress: next })
    assert.ok(ref)
    assert.doesNotMatch(JSON.stringify(refs.read("user", ref).dialogue), /private-id/)
    const context = openDialogue(refs, "user", input(ref, draft), scope, undefined, undefined, draft).context
    assert.equal(context.taskRevision, 2)
    assert.equal(context.taskProgress?.items[0]?.status, "cancelled")
    assert.equal(context.taskProgress?.items[1]?.dependsOn, undefined)
    assert.equal(context.taskProgress?.items[1]?.evidence, undefined)
    assert.equal(context.taskProgressNeedsReview, true)
})

for (const reviewed of [false, true]) test(`skipping one item needs no new document and preserves prior proofs (reviewed=${reviewed})`, async () => {
    let ref: string | undefined
    const next = { items: [progress.items[0], { id: "b", requirement: "计算利润", status: "skipped" }, progress.items[2]] }
    const expected = reviewed ? { items: [
        { ...next.items[0], evidence: [{ componentId: "ordersList", kind: "component" }] }, ...next.items.slice(1),
    ] } : next
    const steps = [
        toolCall("describe_dataset", { ...target, ...(reviewed && { delivery: {
            goal: "create", review: true, requirements: progress.items.map(({ id, requirement }) => ({ id, requirement })),
        } }) }),
        toolCall("propose_workspace", { mode: "create", taskProgress: progress,
            ...(reviewed && { targets: [{ taskId: "a", kind: "component", componentId: "ordersList" }] }), candidate: {
            ...draft, queries: [{ id: "q", datasourceId: id, sql: "SELECT amount FROM orders" }],
        } }),
        ...(reviewed ? [toolCall("review_delivery", { decision: "deliver", items: [
            { taskId: "a", status: "completed", refs: ["f1"] },
            { taskId: "b", status: "needs_input", reason: "缺少成本", suggestion: "请补充成本口径" },
            { taskId: "c", status: "skipped" },
        ] })] : []),
        { kind: "finish", blocks: [{ kind: "text", text: "已跳过。" }], taskProgress: next },
    ]
    const assistant = new WorkspaceAssistant(source(), () => ({
        async request(context) {
            if (steps.length) return steps.shift()
            assert.partialDeepStrictEqual(context as object, { taskProgress: expected })
            return { kind: "finish", blocks: [{ kind: "text", text: "没有其他待办。" }] }
        },
    }))
    const options = { ...turnOptions, onDialogue(value?: string) { ref = value } }
    const [created] = await assistant.turn(input(), options)
    assert.ok(created?.kind === "draft" && ref)
    const result = await assistant.turn({ ...input(ref, created.document), instruction: "跳过第 2 项" }, {
        ...options, onFeedback(value) { assert.deepEqual(value.taskProgress, expected) },
    })
    assert.deepEqual(result.map(b => b.kind), ["text"])
    await assistant.turn({ ...input(ref, created.document), instruction: "还有什么未完成？" }, options)
})

test("a manual change invalidates a prior completion even if the component ID remains visible", async () => {
    let ref: string | undefined
    const prior = { ...progress.items[0], requirement: "按金额筛选" }
    const skipped = { id: "b", requirement: "计算利润", status: "skipped" }
    const corrected = { items: [{ id: "a", requirement: "按金额筛选", status: "pending" }, skipped] }
    const steps = [
        toolCall("describe_dataset", target),
        toolCall("propose_workspace", { mode: "create", taskProgress: { items: [prior, progress.items[1]] }, candidate: {
            ...draft, queries: [{ id: "q", datasourceId: id, sql: "SELECT amount FROM orders" }],
            components: [{ ...draft.components[0], controls: [{ field: "amount", operator: "eq" }] }],
        } }),
        { kind: "finish", blocks: [{ kind: "text", text: "已跳过。" }], taskProgress: { items: [prior, skipped] } },
    ]
    const assistant = new WorkspaceAssistant(source(), () => ({
        async request(context) {
            if (steps.length) return steps.shift()
            assert.partialDeepStrictEqual(context as object, { taskProgressNeedsReview: true })
            assert.match(JSON.stringify(context), /invalid_reference/)
            return { kind: "finish", blocks: [{ kind: "text", text: "已跳过，筛选待核对。" }], taskProgress: corrected }
        },
    }))
    const options = { ...turnOptions, onDialogue(value?: string) { ref = value } }
    const [created] = await assistant.turn(input(), options)
    assert.ok(created?.kind === "draft" && ref)
    const table = created.document.components[0]!
    assert.ok(table.type === "table" && table.controls?.length)
    delete table.controls
    await assistant.turn({ ...input(ref, created.document), instruction: "跳过第 2 项" }, {
        ...options, onFeedback(value) { assert.deepEqual(value.taskProgress, corrected) },
    })
})

test("a validated create report follows its draft into both planning and execution without trusting browser task state", async () => {
    let ref: string | undefined
    const contexts: unknown[] = []
    const steps = [
        toolCall("describe_dataset", target),
        toolCall("propose_workspace", { mode: "create", taskProgress: progress, candidate: {
            ...draft, queries: [{ id: "q", datasourceId: id, sql: "SELECT amount FROM orders" }],
        } }),
    ]
    const assistant = new WorkspaceAssistant(source(), () => ({
        async planEdit(context) {
            contexts.push(context)
            return toolCall("plan_workspace", { actions: [{ kind: "other" }] })
        },
        async request(context) {
            if (steps.length) return steps.shift()
            contexts.push(context)
            return { kind: "finish", blocks: [{ kind: "question", text: "成本按哪一列？", options: [] }] }
        },
    }))
    const options = { ...turnOptions, onDialogue(value?: string) { ref = value } }
    const [created] = await assistant.turn(input(), options)
    assert.ok(ref && created?.kind === "draft")
    const next = input(ref, created.document)
    assert.equal(assistantTurnSchema.safeParse({ ...next, taskProgress: progress }).success, false)
    await assistant.turn(next, options)
    assert.equal(contexts.length, 2)
    for (const context of contexts) {
        assert.partialDeepStrictEqual(context, { taskProgress: progress })
        assert.doesNotMatch(JSON.stringify(context), /proposalDigest|taskProgressNeedsReview|stamps/)
    }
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
    const removed = resume({ ...next, events: ["declined"] }, "user", { ...draft, components: [] }).context
    assert.equal(removed.taskProgressNeedsReview, true)
    assert.deepEqual(removed.taskProgress?.items, [{ redacted: true }, ...progress.items.slice(1)])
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
    for (const source of ["update", "draft", "review", "finish", "checkpoint"] as const) {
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
            { id: "1", status: "completed", componentIds: ["ordersList"], requirement: "订单明细", redacted: true },
            { redacted: true },
            { ...progress.items[1], id: "3" },
        ])
    }
})
