import { queryOperation } from "../../shared/schemas/workspace-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { assistantTurnSchema, type AssistantBlock, type AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { conversationTools } from "../../server/ai/tools/conversation.js"
import { openDialogue } from "../../server/ai/dialogue.js"
import { DialogueReferences } from "../../server/ai/dialogue-references.js"
import { prepareSources } from "../../server/ai/generation-sources.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { fixtureAccess, fixturePrepareRead, assistantInput, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const id = randomUUID()
const conversationId = randomUUID()
const target = { sourceId: id, tableName: "orders" }
const sources = {
    getPublic: (key: string) => ({ id: key, name: "测试", engine: "sqlite" as const }),
    describe: async (key: string) => {
        if (key !== id) throw Error("offline")
        return {
            preferences: { ...emptyDatasourcePreferences(), access: fixtureAccess({ orders: ["email"], users: ["email"] }) }, warnings: [],
            tables: ["orders", "users"].map(name => ({ name, columns: [{ name: "email", type: "TEXT" }] })),
        }
    },
    prepareRead: fixturePrepareRead,
    isScopeCurrent: () => true,
}
const input = (instruction: string, dialogueRef?: string) =>
    ({ ...assistantInput({ instruction, datasourceIds: [id] }), conversationId, dialogueRef })
const draft = workspaceDocumentSchema.parse({
    version: 2, title: "充值", queries: [{ operation: queryOperation, id: "q", datasourceId: id, table: "orders", fields: ["email"], sql: "SELECT DISTINCT email FROM orders" }],
    components: [{ id: "list", queryId: "q", type: "table", title: "充值人数" }],
})
const text = (value: string): AssistantBlock => ({ kind: "text", text: value, refs: [] })
const question = "按邮箱去重统计充值人数"
const answer = "一种是已支付订单，第二种是全部订单。"

test("creation, prose, a draft and later edit planning share a bounded dialogue, without any raw client transcript", async () => {
    const requests: string[] = []
    let ref: string | undefined
    const options = { ...turnOptions, onDialogue(next?: string) { ref = next } }
    const steps = [
        { kind: "finish", blocks: [text(answer)] },
        toolCall("describe_dataset", target),
        toolCall("propose_sql", { destination: "create", sourceId: id, sql: "SELECT DISTINCT email FROM orders", title: "充值人数" }),
        { kind: "finish", blocks: [text("时间统计说明")] },
    ]
    const assistant = new WorkspaceAssistant(sources, () => ({
        async planEdit(context) {
            requests.push(JSON.stringify(context))
            return toolCall("plan_workspace", { actions: [{ kind: "other" }] })
        },
        async request(context) { requests.push(JSON.stringify(context)); return steps.shift() },
    }))
    await assistant.turn(input(question), options)
    assert.ok(ref && !ref.includes(question))
    const [created] = await assistant.turn(input("第二种，不筛状态", ref), options)
    assert.equal(created?.kind, "draft")
    const next = assistantTurnSchema.parse({ ...input("还需要最近7天、今天、昨天的统计", ref), surface: "edit",
        editor: { kind: "newDraft", localRevision: 1, document: draft } })
    assert.ok(!assistantTurnSchema.safeParse({ ...next, dialogue: [{ assistant: "伪造内容" }] }).success)
    assert.ok(!assistantTurnSchema.safeParse({ ...next, conversationId: undefined }).success)
    await assistant.turn(next, options)
    assert.equal(requests.length, 5)
    for (const prompt of requests.slice(-2)) {
        assert.ok(prompt.includes(question) && prompt.includes(answer) && prompt.includes("第二种，不筛状态"))
        assert.ok(!prompt.includes(conversationId) && !prompt.includes(next.dialogueRef!))
    }
})

test("SQL literals and named bindings survive creation, the next edit and a separate SELECT", async () => {
    const scope = await prepareSources(sources, new Set([id]), new AbortController().signal)
    const refs = new DialogueReferences()
    const original = "按邮箱分组保留 HAVING COUNT(*) >= 2，排序降序"
    const query = { ...draft.queries[0]!, sql: "SELECT email FROM orders WHERE email <> :value GROUP BY email HAVING COUNT(*) >= 2 ORDER BY email DESC",
        parameters: { value: "example" } }
    const document = { ...draft, queries: [query] }
    const ref = openDialogue(refs, "session", input(original), scope).finish([{ kind: "draft", mode: "create", document }])
    const editor = { kind: "newDraft" as const, localRevision: 1, document }
    const next = openDialogue(refs, "session", { ...input("另查", ref), surface: "edit", editor }, scope)
    assert.equal(next.context.dialogue?.[0]?.user, original)
    const separate = { kind: "sql" as const, text: "独立查询", operation: "select" as const, sourceId: id,
        table: "users", sql: "SELECT email FROM users WHERE email <> :title", parameters: { title: "standalone" } }
    const second = next.finish([separate])
    const replay = input("保持条件只改排序", second)
    const follow = openDialogue(refs, "session", replay, scope)
    assert.deepEqual(follow.context.dialogue?.at(-1)?.query,
        { datasourceId: id, sql: separate.sql, parameters: separate.parameters })
    const narrowed = await prepareSources(sources, new Set([id]), new AbortController().signal, target)
    assert.doesNotMatch(JSON.stringify(openDialogue(refs, "session", replay, narrowed).context), /standalone|SELECT email FROM users/)
    assert.doesNotMatch(JSON.stringify(openDialogue(refs, "other", replay, scope).context), /standalone/)
    assert.doesNotMatch(JSON.stringify(openDialogue(refs, "session", { ...replay, conversationId: randomUUID() }, scope).context), /standalone/)
    const denied = next.finish([{ ...separate, sql: "SELECT email FROM users WHERE secret = :title" }])
    assert.equal(openDialogue(refs, "session", input("继续", denied), scope).context.dialogue?.at(-1)?.query, undefined)
})

test("a private period or control masks the request without deleting its authorized standalone SELECT", async () => {
    const timedSources = { ...sources, async describe(key: string) {
        const schema = await sources.describe(key)
        schema.tables[0]!.columns.push({ name: "created_at", type: "DATETIME" })
        schema.preferences.access = fixtureAccess({ orders: ["email", "created_at"], users: ["email"] })
        return schema
    } }
    const scope = await prepareSources(timedSources, new Set([id]), new AbortController().signal)
    const refs = new DialogueReferences()
    const document = workspaceDocumentSchema.parse({ ...draft, components: [{ ...draft.components[0],
        period: { field: "created_at", range: { type: "fixed", from: "2026-01-01", to: "2026-02-01" } },
        controls: [{ id: "account", field: "email", label: "邮箱", operator: "eq", valueType: "text", defaultValue: "secret-default" }],
    }] })
    const editor = { kind: "newDraft" as const, localRevision: 1, document }
    const open = (instruction: string, dialogueRef?: string) => openDialogue(refs, "session", {
        ...input(instruction, dialogueRef), surface: "edit", editor,
    }, scope)
    const read = { kind: "sql" as const, text: "仅供用户查看", operation: "select" as const, sourceId: id, table: "users",
        sql: "SELECT email FROM users WHERE email <> :excluded", parameters: { excluded: "sql-parameter" } }
    const expected = { datasourceId: id, sql: read.sql, parameters: read.parameters }
    for (const instruction of ["查 2026 年用户信息", "secret-default"]) {
        const ref = open(instruction).finish([read])
        assert.ok(ref)
        const sealed = refs.read("session", ref).dialogue!
        assert.equal(sealed.turns[0]?.user, undefined)
        const replay = open("调整排序", ref)
        assert.deepEqual(replay.context.dialogue?.[0]?.query, expected)
        assert.doesNotMatch(JSON.stringify([sealed, replay.context]), /查 2026 年|2026-0[12]-01|secret-default|仅供用户查看/)
        const bad = open(instruction).finish([{ ...read, sql: "SELECT private_column FROM users" }])
        assert.equal(open("继续", bad).context.dialogue, undefined)
        assert.equal(open(instruction).finish([{ ...read, operation: "delete", sql: "DELETE FROM users" }]), undefined)
    }
    // Adding a protected value in a later edit removes earlier text from the
    // sealed history, even if the control is subsequently removed.
    const first = openDialogue(refs, "session", input("查 2026 年用户信息"), scope).finish([read])
    const later = open("继续", first).finish([text("已收到")])
    const clean = openDialogue(refs, "session", input("再次调整", later), scope)
    assert.equal(clean.context.dialogue?.[0]?.user, undefined)
    assert.deepEqual(clean.context.dialogue?.[0]?.query, expected)
})

test("a saved grouping value within another request masks only that token in completed history", async () => {
    const scope = await prepareSources(sources, new Set([id]), new AbortController().signal)
    const refs = new DialogueReferences()
    const document = workspaceDocumentSchema.parse({ ...draft, components: [{ ...draft.components[0], columns: [{
        field: "email", group: "1", hint: "A private-display",
    }] }] })
    const editor = { kind: "newDraft" as const, localRevision: 1, document }
    const open = (task: AssistantTurn) => openDialogue(refs, "session", task, scope)
    const created = open(input("创建列表")).finish([{ kind: "draft", mode: "create", document }])
    const edit = { ...input("统计支付订单数 需要今天、昨天、最近1年的", created), surface: "edit" as const, editor }
    const changed = open(edit).finish([{ kind: "draft", mode: "edit", document }])
    const context = open({ ...input("看另一张表", changed), surface: "edit", editor }).context
    assert.deepEqual(context.dialogue?.map(t => t.user), ["创建列表", "统计支付订单数 需要今天、昨天、最近…年的"])
    assert.ok(!JSON.stringify(context).includes("private-label"))
    const next = open({ ...input("A private-display 其他 １ 类 １ 项 A11 22", changed), surface: "edit", editor })
        .finish([{ kind: "draft", mode: "edit", document }])
    const last = open({ ...input("继续", next), surface: "edit", editor })
    assert.equal(last.context.dialogue?.at(-1)?.user, "… 其他 … 类 … 项 A11 22")
    assert.ok(!("pendingTask" in last.context))
})

test("generated column annotations keeps a safe creation instruction but never its private values", async () => {
    const scope = await prepareSources(sources, new Set([id]), new AbortController().signal)
    const refs = new DialogueReferences()
    const base = draft.components[0]!
    const document = workspaceDocumentSchema.parse({ ...draft, components: [{ ...base, columns: [{
        field: "email", group: "private-value", hint: "private-label",
    }] }] })
    const open = (task: AssistantTurn) => openDialogue(refs, "session", task, scope)
    for (const message of ["创建联系人列表", "private-value", "private-label"]) {
        const ref = open(input(message)).finish([{ kind: "draft", mode: "create", document }])
        const context = open({ ...input("统计总数", ref), surface: "edit", editor: { kind: "newDraft", localRevision: 1, document } }).context
        if (message === "创建联系人列表") assert.equal(context.dialogue?.[0]?.user, message)
        assert.ok(!JSON.stringify(context).includes("private-"))
    }
})

test("old model text never authorizes a condition, crosses a session, source selection, target or saved workspace", async () => {
    const refs = new DialogueReferences()
    const scope = await prepareSources(sources, new Set([id]), new AbortController().signal)
    const workspaceId = randomUUID()
    const saved: AssistantTurn = { ...input(question), surface: "edit", editor: {
        kind: "saved", workspaceId, localRevision: 0, revision: 1, document: draft,
    } }
    const open = (task: AssistantTurn) => openDialogue(refs, "session", task, scope)
    const ref = open(saved).finish([text(answer)])
    const task = { ...saved, dialogueRef: ref, instruction: "第二种" }
    assert.ok(open(task).context.dialogue)
    assert.equal(open({ ...task, conversationId: randomUUID() }).context.dialogue, undefined)
    assert.equal(open({ ...task, editor: { ...saved.editor!, kind: "saved", workspaceId: randomUUID(), revision: 2 } }).context.dialogue, undefined)
    assert.equal(openDialogue(refs, "other", task, scope).context.dialogue, undefined)
    assert.equal(open({ ...task, dialogueRef: ref + "x" }).context.dialogue, undefined)
    const narrow = await prepareSources(sources, new Set([id]), new AbortController().signal, target)
    assert.equal(openDialogue(refs, "session", task, narrow).context.dialogue, undefined)
    const multi = { ...saved, datasourceIds: [id, randomUUID()] }
    const partial = await prepareSources(sources, new Set(multi.datasourceIds), new AbortController().signal)
    const partialRef = openDialogue(refs, "session", multi, partial).finish([text("另一来源")])
    assert.equal(open({ ...task, dialogueRef: partialRef }).context.dialogue, undefined)
    const selected = openDialogue(refs, "session", saved, narrow).finish([text("限表候选")])
    const restored = open({ ...task, dialogueRef: selected }).context.dialogue
    assert.equal(restored?.[0]?.user, question)
    assert.equal(restored?.[0]?.assistant, undefined)
})

test("sensitive turns break pending state while SQL parameters leave earlier instructions intact", async () => {
    const scope = await prepareSources(sources, new Set([id]), new AbortController().signal)
    const refs = new DialogueReferences()
    const open = (task: AssistantTurn) => openDialogue(refs, "session", task, scope)
    const marker = "hidden-email@example.test"
    const first = open(input(marker)).finish([text(marker)], [{ path: ["components", 1, "field"], code: "invalid_document" }])
    const active = open(input("重试", first))
    assert.equal(active.context.previousFailure?.[0]?.path[2], "field")
    const privateRef = active.finish([{ kind: "text", text: "私密", refs: [], privateContext: true }])
    const next = open(input("继续", privateRef))
    assert.equal(next.context.previousFailure, undefined)
    assert.ok(!JSON.stringify(next.context).includes("私密"))
    const document = structuredClone(draft)
    document.queries[0]!.sql = "SELECT email FROM orders WHERE email = :email"
    document.queries[0]!.parameters = { email: marker }
    const edited = open({ ...input("继续", privateRef), surface: "edit", editor: { kind: "newDraft", localRevision: 0, document } })
    assert.ok(JSON.stringify(edited.context).includes(marker))
    const removed = open(input("取消筛选后继续", edited.finish([text("已查看设置")])))
    assert.ok(JSON.stringify(removed.context).includes(marker))
    const created = open(input(marker)).finish([{ kind: "draft", mode: "create", document }])
    assert.ok(JSON.stringify(open(input("下一步", created)).context).includes(marker))
    const completed = open(input("Count rows for " + marker + " by month")).finish([{ kind: "draft", mode: "create", document }])
    const followUp = open(input("下一步", completed))
    assert.equal(followUp.context.dialogue?.[0]?.user, "Count rows for " + marker + " by month")
    assert.ok(!("pendingTask" in followUp.context))
})

test("public dialogue stays confined to the original component, revision, file and authorized schema", async () => {
    const refs = new DialogueReferences()
    const schema = await sources.describe(id)
    const load = (preferences = schema.preferences, fileRevision?: number) => prepareSources({
        ...sources, describe: async () => ({ ...schema, preferences, fileRevision }),
    }, new Set([id]), new AbortController().signal)
    const scope = await load()
    const document = workspaceDocumentSchema.parse({ ...draft, components: [
        ...draft.components, { ...draft.components[0], id: "another" },
    ] })
    const targeted = (targetComponentId: string, instruction: string, dialogueRef?: string) => ({
        ...assistantInput({ current: document, targetComponentId, instruction, datasourceIds: [id] }), conversationId, dialogueRef,
    })
    const focus = openDialogue(refs, "session", targeted("list", "仅首个组件的条件"), scope).finish([text("old-answer")])
    const same = openDialogue(refs, "session", targeted("list", "继续", focus), scope)
    assert.equal(same.context.dialogue?.[0]?.user, "仅首个组件的条件")
    const sibling = openDialogue(refs, "session", targeted("another", "继续", focus), scope)
    assert.equal(sibling.context.dialogue, undefined)
    const saved = { ...schema.preferences, revision: 1 }
    const next = (source: typeof scope) => openDialogue(refs, "session", targeted("list", "继续", focus), source)
    for (const changed of [
        await load(saved), await load(schema.preferences, 2),
        await load({ ...schema.preferences, access: fixtureAccess({ users: ["email"] }) }),
        await load({ ...schema.preferences, access: fixtureAccess({ orders: ["email"] }) }),
    ]) assert.equal(next(changed).context.dialogue, undefined)
    schema.tables[1]!.columns[0]!.type = "INTEGER"
    assert.equal(next(await load()).context.dialogue, undefined)
})

test("previous dates remain conversational context without a second interpretation", async () => {
    const scope = await prepareSources(sources, new Set([id]), new AbortController().signal)
    const refs = new DialogueReferences()
    const open = (task: AssistantTurn) => openDialogue(refs, "session", task, scope)
    const ref = open(input("统计 2026-12-01 到 2026-12-07")).finish([text("备选日期 2026-12-08")])
    const next = open(input("继续", ref))
    assert.match(JSON.stringify(next.context.dialogue), /2026-12-01/)
    assert.ok(!("dateRequest" in next))
})

test("reloading an explicit table selection cannot broaden the model's available tables", async () => {
    let ref: string | undefined
    const options = { ...turnOptions, onDialogue(next?: string) { ref = next } }
    const seen: object[] = []
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(ctx) {
            assert.ok(ctx && typeof ctx === "object")
            seen.push(ctx)
            return { kind: "finish", blocks: [text(answer)] }
        },
    }))
    await assistant.turn({ ...input(question), tableTarget: target }, options)
    assert.ok(ref)
    const resumed = assistantTurnSchema.parse({ ...input("第二种", ref), resumeTable: true })
    await assistant.turn(resumed, options)
    assert.ok(JSON.stringify(seen.at(-1)).includes(answer))
    assert.ok(!JSON.stringify(seen).includes('"users"'))
    for (const ctx of seen) assert.deepEqual(Reflect.get(ctx, "selection"), target)
    await assert.rejects(assistant.turn({ ...resumed, conversationId: randomUUID() }, options), { reason: "ai_dialogue_unavailable" })
    assert.equal(seen.length, 2)
})

test("D12–14: 10, 50, 100 and 200 exchanges retain goals, recent delivery and scoped recall within a bounded window", async () => {
    const scope = await prepareSources(sources, new Set([id]), new AbortController().signal)
    const refs = new DialogueReferences()
    const open = (task: AssistantTurn) => openDialogue(refs, "session", task, scope)
    let ref = open(input(question)).finish([text(answer)])
    for (let i = 1; i < 200; i++) {
        const turn = open(input("时段" + i + "，" + "补充".repeat(210), ref))
        ref = turn.finish(i === 2 || i === 35 ? [{ kind: "draft", mode: "create", document: draft }] : [text("继续统计")])
        assert.ok(ref && ref.length <= 65_536)
        if (![10, 50, 100, 200].includes(i + 1)) continue
        const view = open({ ...input("继续", ref), restoreHistory: true })
        const { dialogue, historySize } = view.context
        assert.equal(historySize, i + 1)
        assert.equal(view.transcript?.length, Math.min(96, i + 1))
        assert.equal(dialogue?.[0]?.user, question)
        assert.equal(dialogue?.findLast(t => t.draft)?.cursor, i >= 35 ? 35 : 2)
        assert.ok(dialogue?.at(-1)?.user?.startsWith("时段" + i + "，"))
        assert.ok(Buffer.byteLength(JSON.stringify(dialogue)) <= 10_241)
        if (i < 27) continue
        assert.doesNotMatch(JSON.stringify(dialogue), /时段27，/)
        const search = conversationTools(view, 8_192).find(tool => tool.name === "search_conversation")!
        const result = search.execute({ search: "时段27，" }, { sources: [], getDataset() { return } })
        assert.partialDeepStrictEqual(result, { ok: true, data: { items: [{ cursor: 27, user: "时段27，" + "补充".repeat(210) }] } })
        assert.doesNotMatch(JSON.stringify(result), /proposalDigest|scope|requestId|dialogueRef/)
    }
    assert.equal(openDialogue(refs, "different", input("继续", ref), scope).messages.length, 0)
    assert.equal(open(input("继续", ref + "x")).messages.length, 0)
})
