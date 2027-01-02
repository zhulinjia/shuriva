import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { openDialogue } from "../../server/ai/dialogue.js"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { DialogueReferences } from "../../server/ai/dialogue-references.js"
import { prepareSources } from "../../server/ai/generation-sources.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import type { TraceEvent } from "../../shared/schemas/assistant-trace.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput, assertDraft, fixturePrepareRead, fixtureSchema, readProposal, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const session = turnOptions.session
const selection = { sourceId, tableName: "records" }
const sources = {
    getPublic: (id: string) => ({ id, engine: "sqlite" as const, name: "业务" }),
    describe: async () => fixtureSchema({ warnings: [], tables: [{
        name: "records", kind: "table" as const, columns: [{ name: "id", type: "INTEGER", nullable: false, primaryKeyPosition: 1 },
            { name: "state", type: "TEXT", comment: "状态" }],
    }] }),
    prepareRead: fixturePrepareRead, isScopeCurrent: () => true,
}
const discussion = "分析异常工作台需要什么"
const layout = "主区列出异常，点开侧栏查看详情"
const constraint = "只查看，不分派"
const notes = [{ kind: "decision", text: constraint }, { kind: "proposal", text: layout }]
const finish = (text: string) => ({ kind: "finish", blocks: [{ kind: "text", text }] })
const readState = toolCall("describe_dataset", { ...selection, field: "state" })
const create = (field: string) => readProposal(sourceId, "SELECT " + field + " FROM records",
    [{ type: "table", id: "list", title: "异常", queryId: "q" }])

type Prompt = {
    workingMemory?: { text: string; role: string; kind: string }[]
    knownDatasets?: { sourceId: string; tableName: string; columns: { name: string }[] }[]
    dialogue?: { user: string; assistant: string }[]
    validation?: { code: string }[]
    purpose?: string
}

function conversation() {
    const conversationId = randomUUID()
    let dialogueRef: string | undefined
    const steps: object[] = []
    const prompts: Prompt[] = []
    const tools: string[][] = []
    const events: TraceEvent[] = []
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(raw, options) {
            prompts.push(raw as Prompt)
            tools.push(Object.keys(options.tools))
            const step = steps.shift()
            assert.ok(step, JSON.stringify((raw as Prompt).validation))
            return step
        },
    }))
    return {
        prompts, tools, events,
        async run(instruction: string, ...actions: object[]) {
            steps.push(...actions)
            const input = { ...assistantInput({ instruction, datasourceIds: [sourceId] }), conversationId, dialogueRef }
            const result = await assistant.turn(input, {
                ...turnOptions, onDialogue: ref => { dialogueRef = ref }, record: event => events.push(event),
            })
            assert.equal(steps.length, 0)
            assert.ok(dialogueRef)
            return result
        },
    }
}

test("a discussion can become a read-only draft without restarting discovery or requiring a plan", async () => {
    const { run, prompts, tools, events } = conversation()
    const response = "分析".repeat(180) + layout + "建议".repeat(180)
    await run(discussion, readState, finish(response))
    await run("结合我们的业务数据，" + constraint, toolCall("organize_context", { notes }), finish("保留只读列表"))
    assert.equal(prompts[2]?.dialogue?.[0]?.assistant, response)
    assert.ok(tools[2]?.includes("organize_context"))
    assert.deepEqual(prompts[3]?.workingMemory?.map(n => n.text), [constraint, layout])
    const draft = assertDraft(await run("按你的建议生成吧", create("state")))
    assert.equal(prompts.length, 5)
    assert.deepEqual(prompts[4]?.workingMemory, [
        { ...notes[0], role: "user", cursor: 1, before: "结合我们的业务数据，" },
        { ...notes[1], role: "assistant", cursor: 0 },
    ])
    assert.deepEqual(prompts[4]?.knownDatasets?.[0]?.columns, [{ name: "state", type: "TEXT", description: "状态" }])
    assert.deepEqual(draft.queries[0]?.fields, ["state"])
    assert.doesNotMatch(JSON.stringify(events), /只查看|不分派|侧栏查看详情/)
    await run("调整方向", toolCall("organize_context", { notes: [] }), finish("换个方案"))
    assert.ok(prompts[5]?.workingMemory)
    assert.equal(prompts[6]?.workingMemory, undefined)
    await run("继续讨论", finish("可以"))
    assert.equal(prompts[7]?.workingMemory, undefined)
})

test("a public note cannot supply a missing column, invent a decision or leak rejected text into feedback", async () => {
    const { run, prompts } = conversation()
    await run("展示 id", readState, finish(layout))
    await run(constraint, toolCall("organize_context", { notes }), toolCall("organize_context", {
        notes: [{ kind: "decision", text: layout }],
    }), toolCall("organize_context", { notes: [{ kind: "open", text: "untrusted-hidden-note" }] }), finish("保留原方案"))
    assert.equal(prompts[4]?.validation?.[0]?.code, "invalid_reference")
    assert.deepEqual(prompts[5]?.workingMemory, prompts[3]?.workingMemory)
    assert.doesNotMatch(JSON.stringify(prompts), /untrusted-hidden-note/)
    const draft = assertDraft(await run("生成", create("id"), toolCall("describe_dataset", { ...selection, field: "id" }), create("id")))
    assert.ok(prompts[7]?.validation?.length)
    assert.deepEqual(draft.queries[0]?.fields, ["id"])
})

test("the delivered projection alone supplies field evidence after a smaller local retry", async () => {
    const conversationId = randomUUID()
    let dialogueRef: string | undefined
    const prompts: Prompt[] = []
    const steps = [readState, finish(layout), create("state"), create("state")]
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(raw, options) {
            prompts.push(raw as Prompt)
            if (prompts.length === 3) options.beforeSend?.(defaultAssistantLimits.requestKiB * 1024 + 1)
            return steps.shift()
        },
    }))
    async function run(instruction: string) {
        return assistant.turn({ ...assistantInput({ instruction, datasourceIds: [sourceId] }), conversationId, dialogueRef },
            { ...turnOptions, onDialogue: ref => { dialogueRef = ref } })
    }
    await run(discussion)
    assertDraft(await run("开始生成"))
    assert.ok(prompts[2]?.knownDatasets)
    assert.equal(prompts[3]?.knownDatasets, undefined)
    assert.ok(prompts[4]?.validation?.length)
    assert.ok(prompts[4]?.knownDatasets)
    assert.equal(steps.length, 0)
})

test("remembered fields never count as the current description for a SQL write proposal", async () => {
    const { run, prompts, tools } = conversation()
    const inspect = toolCall("describe_dataset", selection)
    const mutation = toolCall("propose_sql", { sourceId, destination: "mutation", sql: "DELETE FROM records WHERE id=2" })
    await run("分析", inspect, finish(layout))
    const [block] = await run("生成删除提案", mutation, inspect, mutation)
    assert.ok(prompts[2]?.knownDatasets)
    assert.ok(prompts[3]?.validation?.length)
    assert.equal(prompts[3]?.knownDatasets, undefined)
    assert.equal(tools[3]?.includes("organize_context"), false)
    assert.ok(block?.kind === "sql" && block.operation === "delete")
})

test("reordering and clearing notes without new evidence cannot keep a turn running", async () => {
    const { run, prompts } = conversation()
    const retain = toolCall("organize_context", { notes: [notes[0]] })
    const clear = toolCall("organize_context", { notes: [] })
    await run(constraint, retain, clear, retain, { kind: "finish", blocks: [{ kind: "explanation", text: "重复整理，未生成。" }] })
    assert.equal(prompts.length, 4)
    assert.equal(prompts[3]?.purpose, "explain_failure")
    assert.equal(prompts[3]?.workingMemory, undefined)
    assert.partialDeepStrictEqual(prompts[3], { failedCheck: { tool: "organize_context", code: "no_progress",
        reason: "本次整理对话要点未带来新进展，助手已停止重复尝试。" } })
})

test("a lookup warning permits organizing business context before either discussion or creation", async () => {
    for (const generate of [false, true]) {
        const { run, prompts, tools, events } = conversation()
        const result = await run(constraint, readState, readState, readState,
            toolCall("organize_context", { notes: [notes[0]] }), generate ? create("state") : finish(layout))
        assert.equal(events.filter(e => e.kind === "decision" && e.reason === "retry").length, 1)
        assert.ok(tools[3]?.includes("organize_context") && tools[3]?.includes("propose_workspace"))
        assert.equal(prompts[4]?.workingMemory?.[0]?.text, constraint)
        assert.equal(prompts.length, 5)
        if (generate) assert.deepEqual(assertDraft(result).queries[0]?.fields, ["state"])
        else assert.partialDeepStrictEqual(result[0], { kind: "text", text: layout })
    }
})

test("after a public lookup stalls, the next request can draft from the fields already delivered", async () => {
    const { run, prompts } = conversation()
    const result = await run(constraint, toolCall("organize_context", { notes: [notes[0]] }),
        readState, readState, readState, readState, { kind: "finish", blocks: [{ kind: "explanation", text: "重复查阅，未交付。" }] })
    const notice = result.find(block => block.kind === "text")
    assert.partialDeepStrictEqual(notice, { blocked: "repeat_read", modelText: true })
    assert.equal(prompts.at(-1)?.purpose, "explain_failure")
    assert.equal(prompts.at(-1)?.workingMemory, undefined)
    assert.equal(prompts.at(-1)?.knownDatasets, undefined)
    assertDraft(await run("继续生成", create("state")))
    assert.equal(prompts.at(-1)?.knownDatasets?.[0]?.columns[0]?.name, "state")
    assert.equal(prompts.at(-1)?.workingMemory?.[0]?.text, constraint)
})

test("saved workspace revisions retain discussion, but a newly protected value is removed even after undo", async () => {
    const scope = await prepareSources(sources, new Set([sourceId]), new AbortController().signal)
    const refs = new DialogueReferences()
    const conversationId = randomUUID()
    const workspaceId = randomUUID()
    const document = workspaceDocumentSchema.parse({ version: 3, title: "异常",
        queries: [{ operation: queryOperation, id: "q", datasourceId: sourceId, table: "records", fields: ["state"], sql: "SELECT state FROM records" }],
        components: [{ id: "t", type: "table", queryId: "q", title: "列表" }],
    })
    const initial = openDialogue(refs, session, {
        ...assistantInput({ instruction: constraint, datasourceIds: [sourceId] }), conversationId,
    }, scope)
    initial.workingMemory!.organize({ notes: [notes[0]] })
    const first = initial.finish([{ kind: "draft", mode: "create", document }])
    function open(dialogueRef: string | undefined, revision: number, hint?: string) {
        const latest = workspaceDocumentSchema.parse({ ...document, components: [
            { ...document.components[0], title: revision === 1 ? "列表" : "手工改名", ...(hint && { columns: [{ field: "state", hint }] }) },
        ] })
        return openDialogue(refs, session, {
            ...assistantInput({ instruction: "继续", current: latest, datasourceIds: [sourceId] }), conversationId, dialogueRef,
            editor: { kind: "saved", workspaceId, revision, document: latest, localRevision: 0 },
        }, scope, undefined, latest, latest)
    }
    const saved = open(first, 1)
    assert.equal(saved.context.dialogue?.[0]?.saved, true)
    assert.equal(saved.workingMemory?.context().workingMemory?.[0]?.text, constraint)
    const renamed = open(saved.finish([]), 2)
    assert.equal(renamed.workingMemory?.context().workingMemory?.[0]?.text, constraint)
    const hidden = open(renamed.finish([]), 3, constraint)
    assert.equal(hidden.workingMemory?.context().workingMemory, undefined)
    assert.equal(open(hidden.finish([]), 4).workingMemory?.context().workingMemory, undefined)
})

test("changing AI-visible fields on the same source revokes both projected notes and dataset references", async () => {
    let restricted = false
    let dialogueRef: string | undefined
    const conversationId = randomUUID()
    const prompts: Prompt[] = []
    const steps = [readState, toolCall("organize_context", { notes: [notes[0]] }), finish(layout), finish("重新核对")]
    const assistant = new WorkspaceAssistant({ ...sources, describe: async () => restricted
        ? fixtureSchema({ warnings: [], tables: [{ name: "records", columns: [{ name: "id", type: "INTEGER" }] }] })
        : sources.describe() }, () => ({
        async request(raw) { prompts.push(raw as Prompt); return steps.shift() },
    }))
    for (const instruction of [constraint, "继续"]) {
        await assistant.turn({ ...assistantInput({ instruction, datasourceIds: [sourceId] }), conversationId, dialogueRef },
            { ...turnOptions, onDialogue: ref => { dialogueRef = ref } })
        restricted = true
    }
    assert.equal(prompts[2]?.workingMemory?.[0]?.text, constraint)
    assert.equal(prompts[3]?.workingMemory, undefined)
    assert.equal(prompts[3]?.knownDatasets, undefined)
    assert.doesNotMatch(JSON.stringify(prompts[3]), /只查看|不分派|侧栏查看详情|"state"/)
})

test("memory is branch-local, survives long conversations and public failures, and expires on scope or rule changes", async () => {
    const refs = new DialogueReferences()
    const scope = await prepareSources(sources, new Set([sourceId]), new AbortController().signal)
    const conversationId = randomUUID()
    function open(instruction: string, dialogueRef?: string, rules?: string) {
        const input = { ...assistantInput({ instruction, datasourceIds: [sourceId] }), conversationId, dialogueRef }
        return openDialogue(refs, session, input, scope, undefined, undefined, undefined, false, undefined, rules)
    }
    const first = open(discussion).finish([{ kind: "text", text: layout, refs: [] }])
    const second = open("参考".repeat(290) + constraint, first)
    second.workingMemory!.organize({ notes })
    const branch = second.finish([], undefined, { error: "no_progress" })
    assert.equal(open("重开").workingMemory?.context().workingMemory, undefined)
    assert.equal(open("分支", first).workingMemory?.context().workingMemory, undefined)
    assert.equal(open("变更规则", branch, "changed").workingMemory?.context().workingMemory, undefined)
    const other = { ...assistantInput({ instruction: "切换来源", datasourceIds: [randomUUID()] }), conversationId, dialogueRef: branch }
    assert.equal(openDialogue(refs, session, other, scope).workingMemory?.context().workingMemory, undefined)
    let ref = branch
    for (let i = 0; i < 20; i++) ref = open("讨论".repeat(240), ref).finish([])
    const next = open("继续", ref)
    assert.ok(!next.context.dialogue?.some(message => message.user?.includes(constraint)))
    assert.deepEqual(next.workingMemory?.context().workingMemory?.map(n => n.text), [constraint, layout])
    next.workingMemory!.organize({ notes: [{ kind: "goal", text: "继续" }] })
    const privateTurn = next.finish([], undefined, { privateContext: true })
    assert.deepEqual(open("返回", privateTurn).workingMemory?.context().workingMemory?.map(n => n.text), [constraint, layout])
})

test("prioritizing a current public page leaves sealed user decisions intact and expires on the next turn", async () => {
    const { run, prompts } = conversation()
    await run(constraint, readState, toolCall("organize_context", { notes: [notes[0]] }),
        toolCall("organize_context", { focus: ["r1"] }), finish("按已选条件查看"))
    assert.partialDeepStrictEqual(prompts.at(-1), { focusRefs: ["r1"], workingMemory: [notes[0]] })
    await run("描述一下可用字段", finish("可查看状态"))
    assert.ok(!("focusRefs" in prompts.at(-1)!))
    assert.equal(prompts.at(-1)?.workingMemory?.[0]?.text, constraint)
})
