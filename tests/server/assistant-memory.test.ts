import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { assistantTurnSchema, type AssistantBlock, type AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { openDialogue } from "../../server/ai/dialogue.js"
import { EvidenceReferences } from "../../server/ai/evidence-references.js"
import { prepareSources } from "../../server/ai/generation-sources.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { assistantInput, toolCall, turnOptions } from "../fixtures/assistant-input.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"
import { createDatasourceModule } from "../../server/datasources/module.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"

const id = randomUUID()
const conversationId = randomUUID()
const target = { sourceId: id, tableName: "orders" }
const sources = {
    getPublic: (key: string) => ({ id: key, name: "测试", engine: "sqlite" as const }),
    describe: async (key: string) => {
        if (key !== id) throw Error("offline")
        return {
            preferences: emptyDatasourcePreferences(), warnings: [],
            tables: ["orders", "users"].map(name => ({ name, columns: [{ name: "email", type: "TEXT" }] })),
        }
    },
    isScopeCurrent: () => true,
}
const input = (instruction: string, dialogueRef?: string) =>
    ({ ...assistantInput({ instruction, datasourceIds: [id] }), conversationId, dialogueRef })
const draft = workspaceDocumentSchema.parse({
    version: 2, title: "充值", queries: [{ id: "q", datasourceId: id, table: "orders", fields: ["email"], distinct: true }],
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
        toolCall("query_dataset", { ...target, fields: ["email"], title: "充值人数", mode: "rows" }),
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

test("a saved dictionary code within another request masks only that token in completed history", async () => {
    const scope = await prepareSources(sources, new Set([id]), new AbortController().signal)
    const refs = new EvidenceReferences()
    const document = workspaceDocumentSchema.parse({ ...draft, components: [{ ...draft.components[0], columns: [{
        field: "email", dictionary: [{ value: 1, label: "private-label" }, { value: "A", label: "A private-display" }],
    }] }] })
    const editor = { kind: "newDraft" as const, localRevision: 1, document }
    const open = (task: AssistantTurn) => openDialogue(refs, "session", task, scope)
    const created = open(input("创建列表")).finish([{ kind: "draft", mode: "create", document }])
    const edit = { ...input("统计支付订单数 需要今天、昨天、最近1年的", created), surface: "edit" as const, editor }
    const changed = open(edit).finish([{ kind: "draft", mode: "edit", document }])
    const context = open({ ...input("看另一张表", changed), surface: "edit", editor }).context
    assert.deepEqual(context.dialogue?.map(t => t.user), ["创建列表", "统计支付订单数 需要今天、昨天、最近…年的"])
    assert.ok(!JSON.stringify(context).includes("private-label"))
    const next = open({ ...input("A private-display 其他 Ａ 类 １ 项 A11 22", changed), surface: "edit", editor })
        .finish([{ kind: "draft", mode: "edit", document }])
    const last = open({ ...input("继续", next), surface: "edit", editor })
    assert.equal(last.context.dialogue?.at(-1)?.user, "… 其他 … 类 … 项 A11 22")
    assert.equal(last.pending, undefined)
})

test("generated column formatting keeps a safe creation instruction but never its private values", async () => {
    const scope = await prepareSources(sources, new Set([id]), new AbortController().signal)
    const refs = new EvidenceReferences()
    const base = draft.components[0]!
    const document = workspaceDocumentSchema.parse({ ...draft, components: [{ ...base, columns: [{
        field: "email", dictionary: [{ value: "private-value", label: "private-label" }],
        rules: [{ color: "blue", when: [{ operator: "in", values: ["private-condition"] }] }],
    }] }] })
    const open = (task: AssistantTurn) => openDialogue(refs, "session", task, scope)
    for (const message of ["创建联系人列表", "private-value", "private-label", "private-condition"]) {
        const ref = open(input(message)).finish([{ kind: "draft", mode: "create", document }])
        const context = open({ ...input("统计总数", ref), surface: "edit", editor: { kind: "newDraft", localRevision: 1, document } }).context
        if (message === "创建联系人列表") assert.equal(context.dialogue?.[0]?.user, message)
        assert.ok(!JSON.stringify(context).includes("private-"))
    }
})

test("old model text never authorizes a condition, crosses a session, source selection, target or saved workspace", async () => {
    const refs = new EvidenceReferences()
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

test("sensitive turns break pending state and protected saved literals never enter later dialogue", async () => {
    const scope = await prepareSources(sources, new Set([id]), new AbortController().signal)
    const refs = new EvidenceReferences()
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
    document.queries[0]!.filters.push({ field: "email", operator: "eq", value: marker })
    const edited = open({ ...input("继续", privateRef), surface: "edit", editor: { kind: "newDraft", localRevision: 0, document } })
    assert.ok(!JSON.stringify(edited.context).includes(marker))
    const removed = open(input("取消筛选后继续", edited.finish([text("已查看设置")])))
    assert.ok(!JSON.stringify(removed.context).includes(marker))
    const created = open(input(marker)).finish([{ kind: "draft", mode: "create", document }])
    assert.ok(!JSON.stringify(open(input("下一步", created)).context).includes(marker))
    const completed = open(input("Count rows for " + marker + " by month")).finish([{ kind: "draft", mode: "create", document }])
    const followUp = open(input("下一步", completed))
    assert.equal(followUp.context.dialogue?.[0]?.user, "Count rows for … by month")
    assert.equal(followUp.pending, undefined)
})

test("only the exact confirmed rule append restores public prose, without reusing authority, old answers or rule values", async () => {
    const refs = new EvidenceReferences()
    const schema = await sources.describe(id)
    const load = (preferences = schema.preferences, fileRevision?: number) => prepareSources({
        ...sources, describe: async () => ({ ...schema, preferences, fileRevision }),
    }, new Set([id]), new AbortController().signal)
    const scope = await load()
    const proposal = {
        ...target, ...scope.ruleOrigin(id, target.tableName),
        field: "email", label: "退订邮箱", description: "private-rule-description", dictionary: [{ value: "A9", label: "已退订" }],
    }
    const earlier = openDialogue(refs, "session", input("对每个邮箱去重"), scope)
        .finish([{ kind: "question", text: "old-question", options: [] }])
    const suggest = (ref?: string) => openDialogue(refs, "session", input("private-suggestion", ref), scope).finish([
        { kind: "text", privateContext: true, text: "private-proposal", refs: [], ruleProposal: proposal },
    ])
    const { field, label, description, fingerprint, dictionary } = proposal
    const rule = { id: randomUUID(), status: "confirmed" as const, table: target.tableName, field, label, description, fingerprint, dictionary }
    const saved = { ...schema.preferences, revision: 1, semantics: [rule] }
    const ref = suggest(earlier)
    assert.ok(ref)
    const next = (source: typeof scope, nextRef = ref) => openDialogue(refs, "session", input("按这个统计", nextRef), source)
    const confirmed = await load(saved)
    const restored = next(confirmed)
    assert.equal(restored.context.dialogue?.[0]?.user, "对每个邮箱去重")
    assert.match(restored.context.dialogue?.[1]?.assistant ?? "", /退订邮箱.*orders.email/)
    assert.doesNotMatch(JSON.stringify(restored.context), /old-question|private-|A9|已退订/)
    assert.equal(restored.pending, undefined)
    assert.equal(restored.question, undefined)
    assert.match(next(confirmed, suggest()).context.dialogue?.[0]?.assistant ?? "", /退订邮箱/)
    assert.doesNotMatch(JSON.stringify(next(scope).context), /退订邮箱/)
    const retained = restored.finish([text("按用户确认的规则统计")])
    assert.equal(next(confirmed, retained).context.dialogue?.[0]?.user, "对每个邮箱去重")
    for (const changed of [
        await load({ ...saved, revision: 2 }), await load(saved, 2),
        await load({ ...saved, semantics: [{ ...rule, description: "unrelated" }] }),
        await load({ ...saved, access: { exportDefault: false, tables: [] } }),
        await load({ ...saved, aiScope: { mode: "all", tables: [], excludedTables: ["users"] } }),
    ]) assert.equal(next(changed).context.dialogue, undefined)
    schema.tables[1]!.columns.push({ name: "new_field", type: "TEXT" })
    assert.equal(next(await load(saved)).context.dialogue, undefined)
})

test("previous dates remain conversational context without a second interpretation", async () => {
    const scope = await prepareSources(sources, new Set([id]), new AbortController().signal)
    const refs = new EvidenceReferences()
    const open = (task: AssistantTurn) => openDialogue(refs, "session", task, scope)
    const ref = open(input("统计 2026-12-01 到 2026-12-07")).finish([text("备选日期 2026-12-08")])
    const next = open(input("继续", ref))
    assert.match(JSON.stringify(next.context.dialogue), /2026-12-01/)
    assert.ok(!("dateRequest" in next))
})

test("a rule saved through metadata on SQLite reopens the same page task with a verified receipt", async t => {
    const { app, storage, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const sourceId = await createSource(cookie, "虚构数据", createSqliteFile("A9", ["private-sample-row"]))
    const { sources: service } = createDatasourceModule(storage, new WorkspaceStore(storage))
    t.after(() => service.close())
    const definition = { label: "完成标记", field: "status", description: "业务说明", dictionary: [{ value: "A9", label: "完成" }] }
    const steps = [
        { kind: "finish", blocks: [text("old-model-answer")] },
        toolCall("propose_business_rule", { sourceId, tableName: "records", ...definition }),
        { kind: "finish", blocks: [text("已核实")] },
    ]
    let ref: string | undefined
    let request = ""
    const assistant = new WorkspaceAssistant(service, () => ({
        async request(context) { request = JSON.stringify(context); return steps.shift() },
    }))
    const send = (instruction: string) => assistant.turn({
        ...assistantInput({ instruction, datasourceIds: [sourceId] }), conversationId, dialogueRef: ref,
    }, { ...turnOptions, onDialogue(value) { ref = value } })
    await send("希望汇总完成的记录")
    const [block] = await send("private-rule-instruction")
    assert.ok(block?.kind === "text" && block.ruleProposal)
    const { preferences } = await service.describe(sourceId)
    const response = await app.inject({
        method: "PUT", url: "/api/datasources/" + sourceId + "/metadata", headers: { ...WRITE_HEADERS, cookie },
        payload: { ...preferences, semantics: [{ ...definition, table: "records", id: randomUUID(),
            status: "confirmed", fingerprint: block.ruleProposal.fingerprint }] },
    })
    assert.equal(response.statusCode, 200)
    await send("继续")
    assert.match(request, /希望汇总完成的记录/)
    assert.match(request, /已确认业务规则「完成标记」/)
    assert.doesNotMatch(request, /private-|old-model-answer/)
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
    await assert.rejects(assistant.turn({ ...resumed, conversationId: randomUUID() }, options), { reason: "ai_source_scope_changed" })
    assert.equal(seen.length, 2)
})

test("a long thread preserves its first task and latest correction within the request budget", async () => {
    const scope = await prepareSources(sources, new Set([id]), new AbortController().signal)
    const refs = new EvidenceReferences()
    const open = (task: AssistantTurn) => openDialogue(refs, "session", task, scope)
    let ref = open(input(question)).finish([text(answer)])
    for (let i = 0; i < 70; i++) {
        ref = open(input("时段" + i + "，" + "补充".repeat(210), ref)).finish([text("继续统计")])
        assert.ok(ref && ref.length <= 65_536)
    }
    const { dialogue } = open(input("继续", ref)).context
    assert.equal(dialogue?.[0]?.user, question)
    assert.ok(dialogue?.at(-1)?.user?.startsWith("时段69"))
    assert.ok(Buffer.byteLength(JSON.stringify(dialogue)) <= 10_241)
})
