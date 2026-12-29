import { strict as assert } from "node:assert"
import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { ReadActionCatalog } from "../../server/actions/read-catalog.js"
import { DialogueReferences } from "../../server/ai/dialogue-references.js"
import { openDialogue } from "../../server/ai/dialogue.js"
import { AssistantEvidence } from "../../server/ai/evidence.js"
import { prepareSources, type GenerationSources } from "../../server/ai/generation-sources.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { storedMemorySchema } from "../../server/ai/schemas/workspace-memory.js"
import { taskChecks } from "../../server/ai/memory-projection.js"
import { memoryTools } from "../../server/ai/tools/workspace-memory.js"
import { prepareScope } from "../../server/ai/turn-scope.js"
import { mergeProgress, WorkspaceMemoryService } from "../../server/ai/workspace-memory.js"
import { stageProgressIssues } from "../../server/ai/workspace-stage.js"
import { createStorage } from "../../server/storage.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { assistantResponseSchema, assistantTurnSchema, type AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import { taskProgressSchema } from "../../shared/schemas/task-progress.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { memoryChangeSchema, type SavedTask, type WorkspaceMemory } from "../../shared/schemas/workspace-memory.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { assistantInput, fixturePrepareRead, fixtureSchema, turnOptions } from "../fixtures/assistant-input.js"

const id = randomUUID()
const doc = workspaceDocumentSchema.parse({
    version: 2,
    title: "采购分析",
    queries: [
        {
            operation: queryOperation,
            id: "one",
            datasourceId: id,
            table: "invoices",
            fields: ["amount"],
            sql: "SELECT amount FROM invoices",
        },
    ],
    components: ["first", "second"].map((key) => ({ id: key, type: "table", title: key, queryId: "one" })),
})
const progress = taskProgressSchema.parse({
    items: [
        {
            id: "a",
            requirement: "采购清单",
            status: "completed",
            componentIds: ["first"],
            evidence: [{ componentId: "first", kind: "component" }],
        },
        { id: "b", requirement: "关联清单", status: "completed", dependsOn: ["a"], componentIds: ["second"] },
        { id: "c", requirement: "汇总", status: "pending" },
        { id: "d", requirement: "产品对比", status: "cancelled" },
    ],
})
const rule = { title: "统计约定", requirement: "按全部月份统计" }
const signal = new AbortController().signal
const session = "test-session"
const check = () => {}
function version(view: WorkspaceMemory) {
    return { workspaceRevision: view.workspaceRevision, memoryRevision: view.memoryRevision }
}
function reference(task: SavedTask, view: WorkspaceMemory) {
    return { id: task.id, revision: task.revision, memoryRevision: view.memoryRevision }
}

function environment(t: TestContext) {
    const directory = mkdtempSync(join(tmpdir(), "shuriva-memory-"))
    let storage = createStorage(directory)
    t.after(() => {
        storage.close()
        rmSync(directory, { recursive: true, force: true })
    })
    let revision = 1
    const catalog = new ReadActionCatalog()
    const sources: GenerationSources = {
        getPublic: (key) => ({ id: key, name: key, engine: "sqlite" }),
        describe: async () => {
            const schema = fixtureSchema({ warnings: [], tables: [{ name: "invoices", columns: [{ name: "amount", type: "INTEGER" }] }] })
            schema.preferences.revision = revision
            return schema
        },
        isScopeCurrent: () => true,
        prepareRead: fixturePrepareRead,
    }
    let store = new WorkspaceStore(storage)
    let memory = new WorkspaceMemoryService(storage, sources, store, catalog)
    const saved = store.create(doc)
    function input(resumeTask?: AssistantTurn["resumeTask"], instruction = "继续"): AssistantTurn {
        const current = store.requireWorkspace(saved.id)
        return {
            ...assistantInput({ instruction, datasourceIds: [id], current: current.document }),
            conversationId: randomUUID(),
            resumeTask,
            editor: { kind: "saved", workspaceId: current.id, revision: current.revision, localRevision: 0, document: current.document },
        }
    }
    async function open(request = input()) {
        const prepared = await prepareScope(request, session, signal, sources, new AssistantEvidence(sources, catalog), catalog)
        const value = memory.open(request, store.requireWorkspace(saved.id).document, prepared)
        return { ...value, ...memoryTools(request, prepared.scope, value, 4096) }
    }
    const get = () => memory.manage(saved.id, check)
    const saveRule = async () => memory.manage(saved.id, check, { ...version(await get()), action: "saveRule", rule })
    async function start() {
        const receipt = (await open()).issue(session, "edit", doc, progress, false)
        assert.ok(receipt)
        const apply = await memory.bind(receipt, session, doc, saved)
        const release = store.write(() => apply(store.update(saved.id, saved.revision, doc)))
        release()
        return get()
    }
    return {
        saved,
        input,
        open,
        get,
        start,
        saveRule,
        sources,
        get memory() {
            return memory
        },
        get store() {
            return store
        },
        get db() {
            return storage.db
        },
        get storage() {
            return storage
        },
        revoke() {
            revision++
        },
        restoreScope() {
            revision = 1
        },
        restart() {
            storage.close()
            storage = createStorage(directory)
            store = new WorkspaceStore(storage)
            memory = new WorkspaceMemoryService(storage, sources, store, catalog)
        },
    }
}

test("staging a subset preserves verified prerequisites and refuses unresolved dependencies", async (t) => {
    const env = environment(t)
    const task = (await env.start()).tasks[0]!
    const report = taskProgressSchema.parse({
        items: [
            { id: "b", requirement: "关联清单", status: "pending" },
            { id: "c", requirement: "汇总", status: "pending", dependsOn: ["b"] },
        ],
    })
    const turn = { context: { instruction: "继续", surface: "edit" as const }, priorTaskProgress: task.progress, resumed: task }
    const stage = { groups: [["b"], ["c"]], index: 0 }
    assert.deepEqual(stageProgressIssues(turn, stage, report), [])
    assert.deepEqual(mergeProgress(task, report).progress.items[1]!.dependsOn, ["a"])
    assert.ok(stageProgressIssues({ ...turn, resumed: { ...task, needsReview: ["a"] } }, stage, report).length)
    assert.ok(stageProgressIssues({ ...turn, resumed: undefined }, stage, report).length)
})

test("only an explicit, current request can resume one paused item", async (t) => {
    const env = environment(t)
    const receipt = (await env.open()).issue(
        session,
        "edit",
        doc,
        { items: [progress.items[0]!, { id: "held", requirement: "待定", status: "paused" }, progress.items[3]!] },
        false,
    )
    assert.ok(receipt)
    const apply = await env.memory.bind(receipt, session, doc, env.saved)
    env.store.write(() => apply(env.store.update(env.saved.id, 1, doc)))()
    const view = await env.get()
    const task = view.tasks[0]!
    assert.equal(task.status, "active")
    await assert.rejects(() => env.open(env.input(reference(task, view))))
    const resume = (itemId: string) =>
        env.memory.manage(env.saved.id, check, { ...version(view), action: "resumeItem", id: task.id, revision: task.revision, itemId })
    for (const key of ["a", "d", "unknown"]) await assert.rejects(() => resume(key))
    const current = await resume("held")
    await assert.rejects(() => resume("held"))
    const opened = await env.open(env.input(reference(current.tasks[0]!, current)))
    assert.deepEqual(
        opened.task?.progress.items.map((i) => i.status),
        ["completed", "pending", "cancelled"],
    )
})

test("a sealed dialogue must not resume paused, cancelled or removed groups", async (t) => {
    const env = environment(t)
    const refs = new DialogueReferences()
    const scope = await prepareSources(env.sources, new Set([id]), signal)
    const input = env.input()
    const dialogue = openDialogue(refs, session, input, scope, undefined, doc, doc)
    let view = await env.start()
    const task = view.tasks[0]!
    const dialogueRef = dialogue.finish([{ kind: "draft", mode: "edit", document: doc }], undefined, {
        taskProgress: progress,
        taskLink: { id: task.id, revision: task.revision, memoryRevision: 0 },
    })
    assert.ok(dialogueRef)
    const received: boolean[] = []
    const assistant = new WorkspaceAssistant(
        env.sources,
        () => ({
            async request(context) {
                received.push(!!(context && typeof context === "object" && "taskProgress" in context && context.taskProgress))
                return { kind: "finish", blocks: [{ kind: "question", text: "请说明接下来的调整范围。", options: [] }] }
            },
        }),
        { dialogues: refs, memory: env.memory, assertSavedEditor: () => doc },
    )
    const ask = () => assistant.turn({ ...env.input(), conversationId: input.conversationId, dialogueRef }, turnOptions)
    await ask()
    for (const state of ["pause", "cancel", "remove"] as const) {
        view = await env.memory.manage(env.saved.id, check, {
            ...version(view),
            action: "task",
            state,
            id: task.id,
            revision: view.tasks[0]!.revision,
        })
        await ask()
    }
    assert.deepEqual(received, [true, false, false, false])
})

test("a component restricted to a new binding cannot inherit an earlier global rule", async (t) => {
    const env = environment(t)
    await env.saveRule()
    const request = env.input()
    request.editor!.targetComponentId = "first"
    assert.equal((await env.open(request)).context?.workspaceRules?.total, 1)
    request.editor!.document.queries[0]!.sql = "SELECT amount FROM invoices ORDER BY amount"
    const changed = await env.open(request)
    assert.equal(changed.context?.workspaceRules, undefined)
    assert.ok(!changed.tools.some((t) => t.name === "read_workspace_rules"))
})

test("a full encrypted directory preserves all groups but loads only the selected task and a bounded rule index", async (t) => {
    const env = environment(t)
    await env.start()
    const initial = await env.saveRule()
    const document = structuredClone(doc)
    document.components = Array.from({ length: 40 }, (_, i) => ({ ...doc.components[0]!, id: "c" + i, title: "明细" + i }))
    env.store.update(env.saved.id, initial.workspaceRevision, document)
    // Expand an authorized encrypted fixture without 160 unrelated write transactions.
    const row = env.db.prepare("SELECT encrypted_payload FROM workspace_assistant_memory WHERE workspace_id=?").get(env.saved.id) as {
        encrypted_payload: string
    }
    const state = storedMemorySchema.parse(env.storage.open(row.encrypted_payload))
    const tasks = Array.from({ length: 32 }, (_, group) => {
        const progress = taskProgressSchema.parse({
            items: document.components.map(({ id }, i) => ({
                id: "item" + i,
                requirement: "第" + group + "组事项" + i + "内容".repeat(90),
                status: i === 39 ? "pending" : "completed",
                ...(i !== 39 && { componentIds: [id], evidence: [{ componentId: id, kind: "component" }] }),
                ...(i && { dependsOn: ["item" + (i - 1)] }),
            })),
        })
        return { ...state.tasks[0]!, id: randomUUID(), progress, checks: taskChecks(document, progress) }
    })
    const rules = Array.from({ length: 128 }, (_, i) => ({
        ...state.rules[0]!,
        id: randomUUID(),
        title: "规则" + i,
        requirement: "约定".repeat(145) + i,
    }))
    const payload = env.storage.seal(storedMemorySchema.parse({ ...state, tasks, rules }))
    env.db.prepare("UPDATE workspace_assistant_memory SET encrypted_payload=? WHERE workspace_id=?").run(payload, env.saved.id)
    const view = await env.get()
    assert.equal(view.tasks.flatMap((task) => task.progress.items).length, 1280)
    assert.equal(view.rules.length, 128)
    const ref = reference(tasks[31]!, view)
    const request = env.input(ref)
    const prepared = await prepareScope(request, session, signal, env.sources, new AssistantEvidence(env.sources))
    const samples = []
    for (let i = 0; i < 12; i++) {
        const start = performance.now()
        const memory = env.memory.open(request, document, prepared)
        const { context } = memoryTools(request, prepared.scope, memory, 4096)
        if (i >= 2) samples.push(performance.now() - start)
        assert.equal(memory.view?.tasks.length, 1)
        assert.deepEqual(memory.task?.progress, tasks[31]!.progress)
        assert.equal(context?.workspaceRules?.total, 128)
        assert.ok(Buffer.byteLength(JSON.stringify(context?.workspaceRules)) <= 4096)
    }
    const sorted = samples.sort((a, b) => a - b)
    t.diagnostic(
        JSON.stringify({
            encryptedBytes: Buffer.byteLength(payload),
            samples: sorted.length,
            medianMs: Math.round(sorted[5]!),
            maxMs: Math.round(sorted.at(-1)!),
        }),
    )
    await assert.rejects(() => env.memory.manage(env.saved.id, check, { ...version(view), action: "saveRule", rule }))
    const current = env.store.requireWorkspace(env.saved.id)
    const receipt = (await env.open()).issue(session, "edit", document, tasks[0]!.progress, false)
    assert.ok(receipt)
    const apply = await env.memory.bind(receipt, session, document, current)
    assert.throws(() => env.store.write(() => apply(env.store.update(current.id, current.revision, document))),
        { reason: "workspace_progress_full" })
    assert.equal(env.store.requireWorkspace(current.id).revision, current.revision)
    assert.deepEqual(await env.get(), view)
})

test("A22 A23 verified column evidence survives a table caption change but rechecks bindings, formats, grants and dependants", async t => {
    const env = environment(t)
    const original = structuredClone(doc)
    const table = original.components[0]!
    assert.ok(table.type === "table")
    table.columns = [{ field: "amount", label: "单位" }]
    // Stored documents go back through Zod, which may reorder object keys.
    const report = structuredClone(progress)
    report.items[0]!.requirement = "金额列显示四位小数"
    report.items[0]!.evidence = [{ kind: "column", componentId: table.id, field: "amount" }]
    const receipt = (await env.open()).issue(session, "edit", original, report, false)
    assert.ok(receipt)
    const apply = await env.memory.bind(receipt, session, original, env.saved)
    env.store.write(() => apply(env.store.update(env.saved.id, env.saved.revision, original)))()
    const renamed = structuredClone(original)
    renamed.components[0]!.title = "新标题"
    const extra = workspaceDocumentSchema.parse({ ...renamed, queries: [{ ...renamed.queries[0],
        fields: ["amount", "another"], sql: "SELECT amount, amount AS another FROM invoices" }] })
    const unrelated = structuredClone(extra)
    const other = unrelated.components[0]!
    assert.equal(other.type, "table")
    other.columns!.push({ field: "another", label: "分组" })
    assert.deepEqual(taskChecks(extra, report), taskChecks(unrelated, report))
    const mixed = structuredClone(report)
    mixed.items[0]!.evidence!.push({ kind: "component", componentId: table.id })
    assert.notDeepEqual(taskChecks(original, mixed), taskChecks(renamed, mixed))
    let saved = env.store.update(env.saved.id, 2, renamed)
    const view = await env.get()
    const task = view.tasks[0]!
    assert.deepEqual(task.needsReview, [])
    assert.equal(task.progress.items[0]?.status, "completed")
    const continued = await env.open(env.input(reference(task, view)))
    assert.deepEqual(continued.task?.needsReview, [])
    for (const kind of ["format", "query", "binding", "transform"]) {
        const after = structuredClone(renamed)
        const updated = after.components[0]!
        assert.ok(updated.type === "table")
        if (kind === "format") updated.columns![0]!.label = "新单位"
        if (kind === "query") after.queries[0]!.sql = "SELECT amount / 100 AS amount FROM invoices"
        if (kind === "binding") after.queries[0]!.datasourceId = randomUUID()
        if (kind === "transform") updated.transforms = [{ id: randomUUID(), target: "amount", version: 1, kind: "browser-js",
            scope: "value", output: "text", digest: "x".repeat(43), bindingFingerprint: "y".repeat(43) }]
        const result = mergeProgress(task, { items: [report.items[2]!] }, renamed, after)
        assert.deepEqual(result.needsReview, ["a", "b"], kind)
        if (kind === "format") {
            saved = env.store.update(saved.id, saved.revision, after)
            assert.deepEqual((await env.get()).tasks[0]?.needsReview, ["a", "b"])
            saved = env.store.update(saved.id, saved.revision, renamed)
            assert.deepEqual((await env.get()).tasks[0]?.needsReview, [])
        }
    }
    env.revoke()
    assert.deepEqual((await env.get()).tasks, [])
    await assert.rejects(() => env.open(env.input(reference(task, view))))
})

test("independent quoted rule proposals require their own confirmation and reject duplicate, unavailable and private inputs", async t => {
    const env = environment(t)
    const request = env.input(undefined, "以后按全部月份统计，金额显示四位小数。不要记录 token。")
    const turn = await env.open(request)
    const tool = turn.tools.find(t => t.name === "suggest_workspace_rule")!
    const submit = (value: object) => tool.execute({ rule: value }, { sources: [], getDataset() { return } })
    assert.ok((await submit(rule)).ok)
    const scoped = { title: "金额精度", requirement: "金额显示四位小数", componentId: "first" }
    assert.ok((await submit(scoped)).ok)
    for (const denied of [rule, { ...scoped, title: "重复" }, { ...scoped, componentId: "missing" },
        { ...rule, title: "改写", requirement: "每月统计" }, { ...rule, title: "敏感", requirement: "不要记录 token" }])
        assert.equal((await submit(denied)).ok, false)
    const suggestions = turn.proposals!()!
    assert.deepEqual(suggestions.map(p => p.rule), [rule, scoped])
    const feedback = assistantResponseSchema.shape.feedback
    const base = { action: "none", notices: [] }
    assert.ok(feedback.safeParse({ ...base, ruleProposals: suggestions }).success)
    assert.equal(feedback.safeParse({ ...base, ruleProposal: suggestions[0] }).success, false)
    const before = await env.get()
    assert.equal(before.rules.length, 0)
    const first = await env.memory.manage(env.saved.id, check, { ...version(before), action: "saveRule", rule })
    assert.equal(first.rules.length, 1)
    await assert.rejects(() => env.memory.manage(env.saved.id, check, { ...version(before), action: "saveRule", rule: scoped }))
    const second = await env.memory.manage(env.saved.id, check, { ...version(first), action: "saveRule", rule: scoped })
    assert.deepEqual(second.rules.map(r => r.requirement), [rule.requirement, scoped.requirement])
})

test("durable task is independent of expired sessions, encrypted, revalidated after restart, scoped and deleted with workspace", async (t) => {
    const env = environment(t)
    await env.start()
    const view = await env.saveRule()
    const raw = env.db.prepare("SELECT * FROM workspace_assistant_memory").get()
    assert.doesNotMatch(JSON.stringify(raw), /采购清单|统计约定|test-session|SELECT amount/)
    assert.equal(view.tasks.length, 1)
    assert.equal(view.rules.length, 1)
    env.restart()
    assert.deepEqual(await env.get(), view)
    const resume = env.input(reference(view.tasks[0]!, view))
    assert.deepEqual((await env.open(resume)).task?.progress, progress)
    const copy = env.store.create(doc)
    assert.deepEqual((await env.memory.manage(copy.id, check)).tasks, [])
    env.revoke()
    const restricted = await env.get()
    assert.equal(restricted.restrictedTasks, 1)
    assert.equal(restricted.restrictedRules, 1)
    assert.deepEqual(restricted.tasks, [])
    assert.deepEqual(restricted.rules, [])
    await assert.rejects(() => env.open(resume))
    assert.doesNotMatch(JSON.stringify((await env.open()).context), /统计约定|采购清单/)
    env.store.remove(env.saved.id, view.workspaceRevision)
    assert.equal(env.db.prepare("SELECT * FROM workspace_assistant_memory").get(), undefined)
})

test("manual change, deletion, dependencies, undo and resumed edits recheck omitted evidence before saving", async (t) => {
    const env = environment(t)
    const started = await env.start()
    const task = started.tasks[0]!
    const changed = structuredClone(doc)
    changed.components[0]!.title = "手动改名"
    const late = mergeProgress(
        task,
        { items: [{ id: "b", requirement: "关联清单", status: "completed", componentIds: ["second"] }] },
        doc,
        changed,
    )
    assert.deepEqual(late.needsReview, ["a", "b"])
    assert.equal(late.progress.items[1]?.status, "in_progress")
    const verified = mergeProgress(task, { items: progress.items.slice(0, 2) }, doc, changed)
    assert.deepEqual(verified.needsReview, [])
    assert.equal(verified.progress.items[1]?.status, "completed")
    const current = env.store.update(env.saved.id, started.workspaceRevision, changed)
    const updated = (await env.get()).tasks[0]!
    assert.deepEqual(updated.needsReview, ["a", "b"])
    assert.equal(updated.progress.items[0]?.evidence, undefined)
    assert.equal(updated.progress.items[3]?.status, "cancelled")
    const deleted = env.store.update(current.id, current.revision, { ...doc, components: doc.components.slice(1) })
    assert.deepEqual((await env.get()).tasks[0]?.missingComponents, ["a"])
    const restored = env.store.update(deleted.id, deleted.revision, doc)
    assert.deepEqual((await env.get()).tasks[0]?.progress, progress)
    const report = taskProgressSchema.parse({ items: [{ id: "c", requirement: "汇总", status: "completed", componentIds: ["second"] }] })
    const merged = mergeProgress(task, report, doc, changed)
    assert.deepEqual(
        merged.progress.items.map((i) => i.status),
        ["in_progress", "in_progress", "completed", "cancelled"],
    )
    assert.deepEqual(merged.needsReview, ["a", "b"])
    assert.throws(() =>
        mergeProgress(task, { items: [{ id: "c", requirement: "替换内容", status: "completed", componentIds: ["second"] }] }),
    )
    const request = env.input(reference(task, started))
    const receipt = (await env.open(request)).issue(session, "edit", changed, merged.progress, false, merged)
    assert.ok(receipt)
    const apply = await env.memory.bind(receipt, session, changed, restored)
    env.store.write(() => apply(env.store.update(restored.id, restored.revision, changed)))()
    const result = await env.get()
    assert.equal(result.tasks.length, 1)
    assert.equal(result.tasks[0]?.revision, 2)
    assert.deepEqual(result.tasks[0]?.needsReview, ["a", "b"])
})

test("pause, cancel, stale receipts and wrong document or session fail before any overwrite", async (t) => {
    const env = environment(t)
    const view = await env.start()
    const task = view.tasks[0]!
    const request = env.input(reference(task, view))
    const turn = await env.open(request)
    const receipt = turn.issue(session, "edit", doc, progress, false)
    assert.ok(receipt)
    const current = env.store.requireWorkspace(env.saved.id)
    await assert.rejects(() => env.memory.bind(receipt, "other", doc, current))
    await assert.rejects(() => env.memory.bind(receipt, session, { ...doc, title: "tamper" }, current))
    await assert.rejects(() => env.memory.bind(receipt, session, doc))
    const apply = await env.memory.bind(receipt, session, doc, current)
    const paused = await env.memory.manage(current.id, check, {
        ...version(view),
        action: "task",
        id: task.id,
        revision: task.revision,
        state: "pause",
    })
    assert.throws(turn.check)
    assert.throws(() => env.store.write(() => apply(env.store.update(current.id, current.revision, { ...doc, title: "stale" }))))
    assert.deepEqual(env.store.requireWorkspace(current.id), current)
    await assert.rejects(() => env.open(env.input(reference(paused.tasks[0]!, paused))))
    const cancelled = await env.memory.manage(current.id, check, {
        ...version(paused),
        action: "task",
        id: task.id,
        revision: paused.tasks[0]!.revision,
        state: "cancel",
    })
    await assert.rejects(() => env.open(env.input(reference(cancelled.tasks[0]!, cancelled))))
    await assert.rejects(() =>
        env.memory.manage(current.id, check, {
            ...version(cancelled),
            action: "task",
            id: task.id,
            revision: cancelled.tasks[0]!.revision,
            state: "resume",
        }),
    )
    assert.equal(assistantTurnSchema.safeParse({ ...request, resumeTask: { ...request.resumeTask, progress } }).success, false)
})

test("confirmed rules, scoped override, replacement, concurrent changes, binding recheck and removal", async (t) => {
    const env = environment(t)
    const initial = await env.saveRule()
    const parent = initial.rules[0]!
    const scoped = { title: "局部统计", requirement: "只按当前月份统计", componentId: "first", overrides: parent.id }
    const local = await env.memory.manage(env.saved.id, check, { ...version(initial), action: "saveRule", rule: scoped })
    const effective = (await env.open()).context?.workspaceRules
    assert.equal(effective?.items.length, 2)
    assert.equal(effective?.items[1]?.overrides, parent.id)
    assert.equal(effective?.items[1]?.componentId, "first")
    const change = {
        action: "saveRule" as const,
        rule: { ...rule, requirement: "只按本季度统计" },
        replace: { id: parent.id, revision: parent.revision },
    }
    await assert.rejects(() => env.memory.manage(env.saved.id, check, { ...version(initial), ...change }))
    const replaced = await env.memory.manage(env.saved.id, check, { ...version(local), ...change })
    assert.equal(replaced.rules.find((r) => r.componentId)?.status, "needs_review")
    const context = JSON.stringify((await env.open()).context)
    assert.match(context, /只按本季度统计/)
    assert.doesNotMatch(context, /按全部月份统计|只按当前月份统计/)
    const removed = await env.memory.manage(env.saved.id, check, {
        ...version(replaced),
        action: "rule",
        id: parent.id,
        revision: 2,
        state: "remove",
    })
    assert.equal((await env.open()).context?.workspaceRules, undefined)
    for (const requirement of [
        "password=never",
        "sk-abcdef1234567",
        "return row.amount",
        "SELECT amount FROM invoices",
        "hello@example.com",
    ]) {
        await assert.rejects(() =>
            env.memory.manage(env.saved.id, check, { ...version(removed), action: "saveRule", rule: { ...rule, requirement } }),
        )
    }
    assert.equal(memoryChangeSchema.safeParse({ ...version(removed), action: "saveRule", rule: { ...rule, script: "x" } }).success, false)
    const enabled = await env.memory.manage(env.saved.id, check, {
        ...version(removed),
        action: "saveRule",
        rule: { ...rule, componentId: "first" },
    })
    const stale = env.input()
    const changed = structuredClone(doc)
    changed.queries[0]!.sql = "SELECT amount FROM invoices ORDER BY amount"
    const saved = env.store.update(env.saved.id, enabled.workspaceRevision, changed)
    assert.equal((await env.get()).rules.at(-1)?.status, "needs_review")
    if (stale.editor?.kind === "saved") stale.editor.revision = saved.revision
    assert.equal((await env.open(stale)).context?.workspaceRules, undefined)
})

test("100, 300 and 1000 turns retain turn 11 rules and tasks while default dialogue stays bounded", async (t) => {
    const env = environment(t)
    const view = await env.start()
    const scope = await prepareSources(env.sources, new Set([id]), signal)
    const refs = new DialogueReferences()
    const conversationId = randomUUID()
    let ref: string | undefined
    const request = env.input()
    let original: string | undefined
    const measurements = []
    for (let i = 1; i <= 1000; i++) {
        const input = {
            ...request,
            conversationId,
            dialogueRef: ref,
            requestId: randomUUID(),
            instruction: i === 11 ? rule.requirement : "请重新核对布局和栏目说明。".repeat(8) + i,
        }
        const dialogue = openDialogue(refs, session, input, scope, undefined, doc, doc)
        ref = dialogue.finish([{ kind: "text", text: "已经记录本轮的需求。".repeat(8) + i, refs: [] }])
        if (i === 11) {
            original = ref
            await env.saveRule()
        }
        if (![100, 300, 1000].includes(i)) continue
        const latest = await env.get()
        const restored = await env.open(env.input(reference(view.tasks[0]!, latest)))
        const bytes = Buffer.byteLength(JSON.stringify(dialogue.context))
        measurements.push({ i, bytes, visible: dialogue.context.dialogue?.length })
        assert.ok(bytes < 32768)
        assert.ok(!JSON.stringify(dialogue.context).includes(rule.requirement))
        assert.equal(restored.task?.progress.items.length, 4)
        assert.equal(restored.context?.workspaceRules?.items[0]?.requirement, rule.requirement)
    }
    assert.ok(original)
    assert.notEqual(refs.read("new-session", original).status, "ok")
    t.diagnostic(JSON.stringify(measurements))
    let calls = 0
    const assistant = new WorkspaceAssistant(
        env.sources,
        () => ({
            async request(context) {
                calls++
                assert.match(JSON.stringify(context), /按全部月份统计/)
                assert.match(JSON.stringify(context), /采购清单/)
                return { kind: "finish", blocks: [{ kind: "question", text: "请说明汇总范围。", options: [] }] }
            },
        }),
        { memory: env.memory, assertSavedEditor: () => doc },
    )
    const latest = await env.get()
    await assistant.turn(env.input(reference(view.tasks[0]!, latest)), { ...turnOptions, session: "new-session" })
    assert.equal(calls, 1)
})

test("bounded rule directory, cursor recovery of every item, and high priority component focus", async (t) => {
    const env = environment(t)
    let view = await env.get()
    for (let i = 0; i < 30; i++) {
        view = await env.memory.manage(env.saved.id, check, {
            action: "saveRule",
            ...version(view),
            rule: {
                title: "约定" + i,
                requirement: "使用指定的分类进行汇总。".repeat(20) + i,
                ...(i === 29 && { componentId: "second" }),
            },
        })
    }
    const turn = await env.open({ ...env.input(), focus: { componentId: "second" } })
    const directory = turn.context?.workspaceRules
    assert.equal(directory?.total, 30)
    assert.ok(directory.nextCursor)
    assert.equal(directory.items[0]?.title, "约定29")
    assert.ok(Buffer.byteLength(JSON.stringify(directory)) < 4096)
    const tool = turn.tools.find((t) => t.name === "read_workspace_rules")
    assert.ok(tool)
    const seen = new Set<string>()
    let cursor: number | undefined = 0
    while (cursor !== undefined) {
        const page = tool.execute(
            { cursor },
            {
                sources: [],
                getDataset() {
                    return
                },
            },
        )
        assert.ok(page.ok)
        const data = page.data as { items: { title: string; requirement: string }[]; nextCursor?: number }
        for (const item of data.items) {
            assert.ok(item.requirement)
            assert.ok(!seen.has(item.title))
            seen.add(item.title)
        }
        cursor = data.nextCursor
    }
    assert.equal(seen.size, 30)
})

test("component restriction excludes another query and its workspace-wide context on the same source", async (t) => {
    const env = environment(t)
    const different = structuredClone(doc)
    different.queries.push({ ...doc.queries[0]!, id: "other" })
    different.components[1] = { ...different.components[1]!, queryId: "other" } as (typeof different.components)[number]
    env.store.update(env.saved.id, 1, different)
    let view = await env.saveRule()
    for (const componentId of ["first", "second"])
        view = await env.memory.manage(env.saved.id, check, {
            action: "saveRule",
            ...version(view),
            rule: { ...rule, title: "范围" + componentId, componentId, overrides: view.rules[0]!.id },
        })
    const request = env.input()
    request.editor!.targetComponentId = "first"
    const scoped = await env.open(request)
    assert.deepEqual(
        scoped.context?.workspaceRules?.items.map((r) => r.title),
        ["范围first"],
    )
    const page = await scoped.tools
        .find((t) => t.name === "read_workspace_rules")!
        .execute(
            {},
            {
                sources: [],
                getDataset() {
                    return
                },
            },
        )
    for (const exposed of [scoped.context, page]) assert.ok(!JSON.stringify(exposed).includes(view.rules[0]!.id))
    assert.ok(!scoped.tools.some((t) => t.name === "suggest_workspace_rule"))
})

test("permission change hides contents, cleanup requires exact confirmation, stale saves cannot reuse lost tickets", async (t) => {
    const env = environment(t)
    await env.start()
    const before = await env.saveRule()
    const document = structuredClone(doc)
    document.components[0]!.id = randomUUID()
    const item = {
        ...progress.items[0]!,
        componentIds: [document.components[0]!.id],
        evidence: [{ kind: "component" as const, componentId: document.components[0]!.id }],
    }
    const turn = await env.open()
    const receipt = turn.issue(session, "edit", document, { items: [item] }, false)
    assert.ok(receipt)
    assert.equal(turn.issue(session, "edit", document, { privateContext: true, items: [item] }, false), undefined)
    env.restart()
    await assert.rejects(() => env.memory.bind(receipt, session, document, { id: env.saved.id, revision: before.workspaceRevision }), {
        reason: "workspace_progress_expired",
    })
    env.revoke()
    const restrictedSet = (await env.get()).restrictedSet
    assert.ok(restrictedSet)
    const change = { ...version(before), action: "clearRestricted" as const, restrictedRules: 1, restrictedTasks: 1, restrictedSet }
    await assert.rejects(() => env.memory.manage(env.saved.id, check, { ...change, restrictedSet: "0".repeat(64) }))
    await assert.rejects(() => env.memory.manage(env.saved.id, check, { ...change, restrictedRules: 0 }))
    const after = await env.memory.manage(env.saved.id, check, change)
    assert.deepEqual([after.restrictedRules, after.restrictedTasks], [0, 0])
    assert.deepEqual(env.store.requireWorkspace(env.saved.id).document, doc)
})

test("a replaced rule cannot be replayed through the old assistant answer or history lookup", async (t) => {
    const env = environment(t)
    const initial = await env.saveRule()
    const prior = initial.rules[0]!
    const input = env.input()
    let ref: string | undefined
    const calls: string[] = []
    const assistant = new WorkspaceAssistant(
        env.sources,
        () => ({
            async request(context) {
                calls.push(JSON.stringify(context))
                return { kind: "finish", blocks: [{ kind: "text", text: rule.requirement, refs: [] }] }
            },
        }),
        { memory: env.memory, assertSavedEditor: () => doc },
    )
    await assistant.turn(input, {
        ...turnOptions,
        onDialogue: (value) => {
            ref = value
        },
    })
    assert.ok(ref)
    await env.memory.manage(env.saved.id, check, {
        action: "saveRule",
        ...version(initial),
        rule: { ...rule, requirement: "仅按季度统计" },
        replace: { id: prior.id, revision: prior.revision },
    })
    await assistant.turn({ ...input, requestId: randomUUID(), dialogueRef: ref }, turnOptions)
    assert.equal(calls.length, 2)
    assert.match(calls[0]!, /按全部月份统计/)
    assert.match(calls[1]!, /仅按季度统计/)
    assert.doesNotMatch(calls[1]!, /按全部月份统计/)
})

test("the set of restricted rules must match the confirmation even if its size is unchanged", async (t) => {
    const env = environment(t)
    const original = await env.saveRule()
    env.revoke()
    const next = await env.memory.manage(env.saved.id, check, {
        action: "saveRule",
        ...version(original),
        rule: { title: "局部约定", requirement: "按分组统计" },
    })
    assert.equal(next.restrictedRules, 1)
    assert.ok(next.restrictedSet)
    env.restoreScope()
    const current = await env.get()
    assert.equal(current.restrictedRules, 1)
    assert.notEqual(current.restrictedSet, next.restrictedSet)
    await assert.rejects(() =>
        env.memory.manage(env.saved.id, check, {
            action: "clearRestricted",
            ...version(next),
            restrictedSet: next.restrictedSet!,
            restrictedRules: 1,
            restrictedTasks: 0,
        }),
    )
    assert.deepEqual(await env.get(), current)
})

test("superseded constraints are excluded from old task reminders as well as conversation text", async (t) => {
    const env = environment(t)
    const scope = await prepareSources(env.sources, new Set([id]), signal)
    const refs = new DialogueReferences()
    const input = env.input()
    const dialogue = openDialogue(refs, session, input, scope, undefined, doc, doc, false, undefined, "previous")
    const dialogueRef = dialogue.finish([{ kind: "draft", mode: "edit", document: doc }], undefined, { taskProgress: progress })
    const next = { ...input, dialogueRef, requestId: randomUUID() }
    assert.equal(
        openDialogue(refs, session, next, scope, undefined, doc, doc, false, undefined, "previous").context.taskProgress?.items.length,
        4,
    )
    assert.equal(openDialogue(refs, session, next, scope, undefined, doc, doc, false, undefined, "changed").context.taskProgress, undefined)
})
