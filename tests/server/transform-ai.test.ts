import { transformKey } from "../../server/workspaces/transform-access.js"
import { transformDigest } from "../../server/workspaces/transform-store.js"
import { fixturePrepareRead } from "../fixtures/assistant-input.js"
import { testAccess } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { enableTransformProposals } from "../fixtures/transform-ai.js"
import { ConfiguredWorkspaceModel } from "../../server/ai/provider.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { DialogueReferences } from "../../server/ai/dialogue-references.js"
import { prepareSources } from "../../server/ai/generation-sources.js"
import { draftTransforms } from "../../server/ai/transform-plan.js"
import { privateDecision, protectSubmission } from "../../server/ai/turn-privacy.js"
import type { Turn } from "../../server/ai/turn-state.js"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { TransformTickets } from "../../server/ai/transform-tickets.js"
import { repairTransformSchema, transformBlockSchema, writeTransformSchema } from "../../server/ai/schemas/transform-plan.js"
import { deliveryTargetSchema } from "../../server/ai/schemas/delivery-target.js"
import type { WorkspaceModel } from "../../server/ai/workspace-model.js"
import { resolveQueryTable } from "../../server/datasources/query-binding.js"
import { transformFingerprint } from "../../server/workspaces/transform-policy.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { assistantResponseSchema, type AssistantResponse } from "../../shared/schemas/assistant-turn.js"
import type { TransformProposal } from "../../shared/schemas/transform-access.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput, toolCall, turnOptions } from "../fixtures/assistant-input.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"

const datasourceId = randomUUID()
const columns = ["name", "email", "visible", "hidden"].map((name) => ({ name, type: "TEXT" }))
const tables = [{ name: "accounts", columns }]
const sources = {
    getPublic: (id: string) => ({ id, name: id, engine: "sqlite" as const }),
    describe: async () => ({ tables, warnings: [], preferences: { ...emptyDatasourcePreferences(), access: testAccess(tables) } }),
    prepareRead: fixturePrepareRead,
    isScopeCurrent: () => true,
}
const instruction = "用显示脚本把账户清单的邮箱前两位和姓名拼起来"
const requirement = "显示 email 前两位，并拼接 name"
const query = { id: "q", datasourceId, table: "accounts", fields: columns.map((item) => item.name),
    operation: { id: "data.query", version: 2 } as const, sql: "SELECT name, email, visible, hidden FROM accounts WHERE name = :name", parameters: { name: "private-filter" } }
const table = {
    type: "table", id: "accounts-table", title: "账户清单", queryId: "q", columns: [
        { field: "email", label: "邮箱", group: "private-key", hint: "private-label" },
        { field: "hidden", hidden: true },
    ],
}
const detail = { type: "detail", id: "detail", title: "明细", queryId: "q" }
const current = workspaceDocumentSchema.parse({ version: 2, title: "账户", queries: [query], components: [table, detail] })
const input = assistantInput({ current, datasourceIds: [datasourceId], instruction })
const actor = { session: turnOptions.session, assertCurrent() {} }
const source = "function transform(input) { return 'private-first-candidate' }"
const second = "function transform(input) { return 'private-replacement' }"
const options = { ...turnOptions, transformProtocol: true }
type Planner = { purpose: "edit_plan"; transformTargets: { title: string; fields: { ref: string; name: string }[] }[] }
function ref(context: Planner, field: string, index = 0) {
    return context.transformTargets[index]!.fields.find((entry) => entry.name === field)!.ref
}

const noTools = async () => { throw new Error("An isolated editor proposal must not enter the ordinary workspace tool loop") }

async function explainScriptFailure(raw: unknown) {
    assert.partialDeepStrictEqual(raw, { purpose: "explain_failure", failedCheck: { tool: "plan_transform" },
        outcome: { draftGenerated: false, delivered: false, saved: false } })
    assert.doesNotMatch(JSON.stringify(raw), /private-|bad-ref_|bindingFingerprint|private-code/)
    const { failedCheck } = raw as { failedCheck: { reason?: string; code?: string } }
    if (failedCheck.code === "invalid_transform") assert.ok(failedCheck.reason)
    return { kind: "finish", blocks: [{ kind: "explanation", text: "展示脚本的提案参数未通过校验，未生成脚本。" }] }
}

test("a count proposal can only receive the aggregate even when its query covers several underlying columns", async t => {
    enableTransformProposals(t)
    const tickets = new TransformTickets()
    t.after(() => tickets.dispose())
    const document = workspaceDocumentSchema.parse({ ...current, components: [
        { type: "count", id: "counter", title: "总数", queryId: "q" },
    ] })
    const instruction = "把总数改成十六进制"
    const proposals: TransformProposal[] = []
    const assistant = new WorkspaceAssistant(sources, () => ({
        request: noTools,
        async planEdit(raw) {
            const context = raw as Planner
            if (context.purpose === "edit_plan") {
                assert.deepEqual(context.transformTargets[0]!.fields.map(item => item.name), ["count"])
                return toolCall("plan_transform", { targetRef: ref(context, "count"), scope: "value", output: "text", requirement: instruction })
            }
            assert.doesNotMatch(JSON.stringify(raw), /private-filter|email|visible|hidden/)
            return toolCall("write_transform", { source: "function transform(input) { return Number(input).toString(16) }" })
        },
    }), { transformTickets: tickets })
    await assistant.turn(assistantInput({ current: document, datasourceIds: [datasourceId], instruction }),
        { ...options, onProposal: proposal => proposals.push(proposal) })
    assert.deepEqual(proposals.map(p => p.candidate.spec.target), ["count"])
})

test("A19 and A20: a validated new draft can continue with individually proposed scripts and fresh handles after save", async t => {
    enableTransformProposals(t)
    const tickets = new TransformTickets()
    t.after(() => tickets.dispose())
    const conversationId = randomUUID()
    const dialogues = new DialogueReferences()
    let dialogueRef: string | undefined
    let feedback: AssistantResponse["feedback"]
    const proposals: TransformProposal[] = []
    const plans: (Planner & { transformQueue?: { componentId: string; field: string; ref: string }[] })[] = []
    const writes: unknown[] = []
    const initial = assistantInput({ instruction: "先建表，再为邮箱和姓名分别提案独立的显示脚本", datasourceIds: [datasourceId] })
    const candidate = { version: 2, title: "列表", queries: [{ id: "q", datasourceId, sql: "SELECT name, email FROM accounts" }],
        components: [{ type: "table", id: "a", title: "明细", queryId: "q" }] }
    const fields = ["email", "name"]
    const create = [
        toolCall("describe_dataset", { sourceId: datasourceId, tableName: "accounts",
            delivery: { goal: "create", review: true, requirements: fields.map(id => ({ id, requirement: "为字段 " + id + " 生成显示脚本" })) } }),
        toolCall("propose_workspace", { mode: "create", candidate,
            targets: fields.map(field => ({ taskId: field, kind: "column", componentId: "a", field, check: "transform" })) }),
    ]
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(raw) {
            const prompt = raw as { expected?: { taskId: string; issue: string }[] }
            if (prompt.expected) return toolCall("review_delivery", { decision: "deliver", items: prompt.expected.map(item => {
                assert.equal(item.issue, "review_incomplete")
                return { taskId: item.taskId, status: "blocked", reason: "尚未提交脚本", suggestion: "在草稿中继续" }
            }) })
            const step = create.shift()
            assert.ok(step)
            return step
        },
        async planEdit(raw) {
            const prompt = raw as Planner
            if (prompt.purpose === "edit_plan") {
                plans.push(prompt)
                const first = plans.length === 1
                return toolCall("plan_transform", { scope: "value", output: "text", requirement: "只显示前两位",
                    targetRef: ref(prompt, first ? "email" : "name"), ...(first && { nextTargetRefs: [ref(prompt, "name")] }) })
            }
            writes.push(raw)
            return toolCall("write_transform", { source: writes.length === 1 ? source : second })
        },
    }), { transformTickets: tickets, dialogues, assertSavedEditor: editor => editor.document })
    const handlers = { ...options, onProposal(value: TransformProposal) { proposals.push(value) },
        onFeedback(value: AssistantResponse["feedback"]) { feedback = value }, onDialogue(value?: string) { dialogueRef = value } }
    const [draft] = await assistant.turn({ ...initial, conversationId }, handlers)
    assert.ok(draft?.kind === "draft" && draft.mode === "create" && dialogueRef)
    assert.deepEqual(feedback?.taskProgress?.items.map(item => item.status), ["needs_input", "needs_input"])
    assert.equal(proposals.length, 0)
    assert.equal(writes.length, 0)
    assert.doesNotMatch(JSON.stringify(draft.document), /transforms/)
    const continued = assistantInput({ current: draft.document, instruction: "继续为两项生成显示提案，只显示前两位", datasourceIds: [datasourceId] })
    const initialQueue = (prompt: Planner) => fields.map(field => ({ componentId: "a", field, ref: ref(prompt, field) }))
    // The same draft may also be saved manually before the first proposal.
    const savedFirst = new WorkspaceAssistant(sources, () => ({
        request: noTools,
        async planEdit(raw) {
            const prompt = raw as Planner & { transformQueue?: unknown }
            assert.deepEqual(prompt.transformQueue, initialQueue(prompt))
            return { kind: "finish", blocks: [{ kind: "text", text: "两项均待继续。" }] }
        },
    }), { transformTickets: tickets, dialogues, assertSavedEditor: editor => editor.document })
    const [savedReply] = await savedFirst.turn({ ...continued, requestId: randomUUID(), conversationId, dialogueRef,
        editor: { kind: "saved", document: draft.document, localRevision: 0, workspaceId: randomUUID(), revision: 1 } },
    { ...options, onProposal() { assert.fail("saving a draft cannot confirm scripts") } })
    assert.equal(savedReply?.kind, "text")
    const blocks = await assistant.turn({ ...continued, conversationId, dialogueRef }, handlers)
    assert.deepEqual(plans[0]?.transformQueue, initialQueue(plans[0]!))
    assert.deepEqual(feedback?.taskProgress?.items.map(i => i.status), ["needs_input", "pending"])
    assert.match(feedback!.taskProgress!.items[1]!.requirement, /name/)
    assert.equal(writes.length, 1)
    assert.equal(proposals.length, 1)
    const proposal = proposals[0]!
    assert.equal(proposal.candidate.spec.target, "email")
    assistantResponseSchema.parse({ requestId: continued.requestId, traceId: randomUUID(), blocks, proposal, feedback })
    const sealed = dialogues.read(options.session, dialogueRef).dialogue
    assert.deepEqual(sealed?.transformQueue?.targets.map(t => t.field), ["name"])
    assert.doesNotMatch(JSON.stringify(sealed), /private-first-candidate|继续为两项生成显示提案/)
    assert.ok(!JSON.stringify(sealed).includes(ref(plans[0]!, "name")))
    const next = dialogueRef

    // Simulate the validated document returned by the save path after explicit trial and confirmation.
    const document = structuredClone(draft.document)
    const component = document.components[0]!
    assert.ok(component.type === "table")
    const q = document.queries[0]!
    const { spec } = proposal.candidate
    component.transforms = [{ ...spec, id: randomUUID(), digest: "b".repeat(43),
        bindingFingerprint: transformFingerprint(component, q, spec, "sqlite", resolveQueryTable(q, tables, "sqlite")) }]
    const editor = { kind: "saved" as const, document, localRevision: 0, workspaceId: randomUUID(), revision: 1 }
    await assistant.turn({ ...continued, requestId: randomUUID(), instruction: "继续下一项，也只显示前两位", conversationId, dialogueRef, editor }, handlers)
    assert.deepEqual(plans[1]?.transformQueue, [{ componentId: "a", field: "name", ref: ref(plans[1]!, "name") }])
    assert.notEqual(ref(plans[0]!, "name"), ref(plans[1]!, "name"))
    assert.deepEqual(proposals.map(p => p.candidate.spec.target), ["email", "name"])
    assert.equal(writes.length, 2)
    assert.equal(component.transforms.length, 1)
    assert.doesNotMatch(JSON.stringify([plans, writes]), /private-first-candidate|private-replacement|b{43}/)
    assert.doesNotMatch(JSON.stringify(writes), /transformQueue|nextTargetRefs/)
    assert.notEqual(proposals[0]?.ref, proposals[1]?.ref)

    const checkScope = async (prompt: unknown) => {
        assert.equal((prompt as { transformQueue?: unknown }).transformQueue, undefined)
        return { kind: "finish", blocks: [{ kind: "text", text: "核对范围。" }] }
    }
    const replay = new WorkspaceAssistant(sources, () => ({ request: checkScope, planEdit: checkScope }),
        { transformTickets: tickets, dialogues, assertSavedEditor: editor => editor.document })
    const hidden = structuredClone(document)
    const first = hidden.components[0]!
    assert.ok(first.type === "table")
    first.columns = [{ field: "name", hidden: true }]
    const unapproved = structuredClone(draft.document)
    const changed = structuredClone(document)
    changed.queries[0]!.sql = "SELECT name, email FROM accounts ORDER BY name"
    for (const changes of [
        { editor: { ...editor, document: unapproved } }, { editor: { ...editor, document: hidden } },
        { editor: { ...editor, document: changed } }, { editor: { ...editor, targetComponentId: "a" } },
        { editor, events: ["declined" as const] }, { editor: continued.editor },
    ]) {
        const [answer] = await replay.turn({ ...continued, ...changes, requestId: randomUUID(), conversationId, dialogueRef: next },
            { ...options, onProposal() { assert.fail("a reminder must not dispatch a proposal") } })
        assert.equal(answer?.kind, "text")
    }
})

test("C40 the seventeenth display target stays available without automatically generating deferred proposals", async t => {
    enableTransformProposals(t)
    const tickets = new TransformTickets()
    t.after(() => tickets.dispose())
    const count = 17
    const components = Array.from({ length: count }, (_, i) => ({ ...table, columns: undefined, id: "item" + i }))
    const document = workspaceDocumentSchema.parse({ ...current, components, queries: [
        { ...query, fields: ["name"], sql: "SELECT name FROM accounts WHERE name = :name" },
    ] })
    const scope = await prepareSources(sources, new Set([datasourceId]), t.signal)
    const targets = components.map(({ id }) => ({ componentId: id, taskId: id, kind: "column", field: "name", check: "transform" } as const))
    const requirements = components.map(({ id }) => ({ id, requirement: "显示简短名称" }))
    const turn = { scope, targets, delivery: { goal: "edit", requirements } } as Turn
    const queued = draftTransforms(turn, document, true, { items: requirements.map(r => ({ ...r, status: "pending" })) })
    assert.deepEqual(queued?.queue.targets.map(t => t.componentId), components.map(c => c.id))
    assert.equal(queued?.progress.items.at(-2)?.status, "needs_input")
    assert.equal(queued?.progress.items.at(-1)?.status, "needs_input")
    assert.doesNotMatch(queued!.progress.items.at(-1)!.reason!, /名额|上限/)
    assert.doesNotMatch(JSON.stringify(queued!.queue), /private-|SELECT|function/)
    const dialogues = new DialogueReferences()
    let dialogueRef: string | undefined
    let feedback: AssistantResponse["feedback"]
    let offers = 0
    let writes = 0
    const assistant = new WorkspaceAssistant(sources, () => ({
        request: noTools,
        async planEdit(raw) {
            const prompt = raw as Planner
            if (prompt.purpose !== "edit_plan") {
                writes++
                return toolCall("write_transform", { source })
            }
            const [targetRef, ...nextTargetRefs] = components.map((_, i) => ref(prompt, "name", i))
            return toolCall("plan_transform", { targetRef, nextTargetRefs, scope: "value", output: "text", requirement: "显示简短名称" })
        },
    }), { transformTickets: tickets, dialogues })
    await assistant.turn({ ...assistantInput({ current: document, instruction, datasourceIds: [datasourceId] }), conversationId: randomUUID() },
        { ...options, onProposal() { offers++ }, onFeedback(value) { feedback = value }, onDialogue(value) { dialogueRef = value } })
    assert.deepEqual({ offers, writes }, { offers: 1, writes: 1 })
    assert.equal(feedback?.taskProgress?.items.length, count)
    assert.equal(feedback!.taskProgress!.items.at(-1)!.status, "pending")
    assert.doesNotMatch(feedback!.taskProgress!.items.at(-1)!.reason!, /名额|上限/)
    const sealed = dialogues.read(options.session, dialogueRef!).dialogue
    assert.equal(sealed?.transformQueue?.targets.length, count - 1)
    assert.equal(sealed?.transformQueue?.targets.at(-1)?.componentId, components.at(-1)?.id)
    assert.doesNotMatch(JSON.stringify(sealed), /private-first-candidate|private-filter|private-key/)
})

test("multiple independent targets use declared raw inputs, one handoff, and identical code without loss of authority", async t => {
    enableTransformProposals(t)
    const tickets = new TransformTickets()
    t.after(() => tickets.dispose())
    const writes: string[][] = []
    const proposals: TransformProposal[] = []
    const assistant = new WorkspaceAssistant(sources, () => ({
        request: noTools,
        async planEdit(context) {
            const prompt = context as Planner
            if (prompt.purpose === "edit_plan") return toolCall("plan_transform", {
                targetRef: ref(prompt, "email"), fields: ["email", "name"], scope: "row", output: "text", requirement,
                additional: [{ targetRef: ref(prompt, "name"), fields: ["name", "email"], scope: "row", output: "text",
                    requirement: "显示姓名和邮箱" }],
            })
            writes.push((context as { inputs: { name: string }[] }).inputs.map(item => item.name))
            assert.doesNotMatch(JSON.stringify(context), /private-first-candidate|private-filter|additional/)
            return toolCall("write_transform", { source })
        },
    }), { transformTickets: tickets })
    const blocks = await assistant.turn(input, { ...options, onProposal: proposal => proposals.push(proposal) })
    assert.deepEqual(writes, [["email", "name"], ["name", "email"]])
    assert.equal(proposals.length, 1)
    const [first] = proposals
    assert.ok(first && first.additional?.length === 1)
    const next = first.additional[0]!
    assert.notEqual(first.ref, next.ref)
    assert.deepEqual([first.candidate.spec.fields, next.candidate.spec.fields], writes)
    assert.equal(first.candidate.source, next.candidate.source)
    assert.doesNotMatch(JSON.stringify(blocks), /private-first-candidate|proposalRef|additional/)
})

test("A19 and A20: a script target cannot prove a format, or reserve stale or duplicate handles", async t => {
    const target = { taskId: "a", kind: "column", componentId: "a", check: "transform" }
    assert.equal(deliveryTargetSchema.safeParse(target).success, false)
    assert.equal(deliveryTargetSchema.safeParse({ ...target, field: "name", expectedDisplay: { format: "text" } }).success, false)
    enableTransformProposals(t)
    const tickets = new TransformTickets()
    t.after(() => tickets.dispose())
    for (const stale of [true, false]) {
        let attempts = 0
        let writes = 0
        let offers = 0
        const assistant = new WorkspaceAssistant(sources, () => ({
            request: noTools,
            async planEdit(raw) {
                const prompt = raw as Planner & { validation?: { path: string[] }[] }
                if (prompt.purpose !== "edit_plan") {
                    assert.equal(attempts, 2)
                    writes++
                    return toolCall("write_transform", { source })
                }
                if (attempts++) {
                    assert.ok(prompt.validation?.some(i => i.path.includes("nextTargetRefs")), JSON.stringify(prompt.validation))
                    return toolCall("plan_transform", { requirement, scope: "row", output: "text", targetRef: ref(prompt, "email") })
                }
                const targetRef = ref(prompt, "email")
                return toolCall("plan_transform", { requirement, scope: "row", output: "text", targetRef,
                    nextTargetRefs: [stale ? "staleRef" : targetRef] })
            },
        }), { transformTickets: tickets })
        await assistant.turn(input, { ...options, onProposal() { offers++ } })
        assert.deepEqual({ attempts, writes, offers }, { attempts: 2, writes: 1, offers: 1 })
    }
})

test("DeepSeek plans with scoped handles and writes using output names, repair never receives the previous candidate", async (t) => {
    enableTransformProposals(t)
    const tickets = new TransformTickets()
    const period = { field: "posted", range: { type: "fixed", from: "1997-11-15", to: "1997-11-16" } }
    const dated = workspaceDocumentSchema.parse({ ...current, queries: [{ ...query, inputs: ["posted"] }], components: [{ ...table, title: "Ledger 1997-11-15", period,
        columns: [...table.columns, { field: "name", label: "Name 1997-11-16" }] }, detail] })
    const input = assistantInput({ current: dated, datasourceIds: [datasourceId], instruction })
    const bodies: string[] = []
    const plans: Planner[] = []
    const toolSets: string[][] = []
    const plannerTools = ["describe_dataset", "describe_workspace", "finish_turn", "list_datasets",
        "list_workspace_capabilities", "plan_transform", "plan_workspace", "propose_sql",
        "propose_workspace", "replan", "update_task_progress", "validate_query"]
    t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, init: RequestInit) => {
        const raw = String(init.body)
        bodies.push(raw)
        const body = JSON.parse(raw)
        const tools = body.tools.map((item: { function: { name: string } }) => item.function.name)
        toolSets.push(tools.sort())
        const prompt = JSON.parse(body.messages.at(-1).content)
        if (prompt.purpose === "edit_plan") {
            plans.push(prompt)
            assert.deepEqual(prompt.transformTargets[0].fields.map((f: { name: string }) => f.name), ["name", "email", "visible"])
            return Response.json(chatToolReply({
                delivery: { goal: "edit", requirements: [{ requirement }] }, requirement, targetRef: ref(prompt, "email"), scope: "row", output: "text",
            }, "plan_transform"))
        }
        assert.equal(prompt.purpose, "write_transform")
        assert.deepEqual(prompt.inputs, [
            { name: "email", type: "text", label: "邮箱" }, { name: "name", type: "text", label: "指定时段" }, { name: "visible", type: "text" },
        ])
        const guidance = body.tools[0].function.description
        assert.match(guidance, /按 name/)
        assert.match(guidance, /map 回调的第二个参数/)
        assert.doesNotMatch(guidance, /\bv[12]\b|row\.index/)
        assert.ok(!body.messages[0].content.includes(guidance))
        assert.equal(prompt.instruction, requirement)
        assert.ok(!raw.includes(instruction))
        assert.doesNotMatch(raw, /private-first-candidate|private-replacement|accounts-table|private-filter|private-label|private-key/)
        return Response.json(chatToolReply({ source: prompt.diagnostic ? second : source }, "write_transform"))
    })
    const datedTables = [{ name: "accounts", columns: [...columns, { name: "posted", type: "DATE" }] }]
    const datedSources = { ...sources, describe: async () => ({ ...await sources.describe(),
        preferences: { ...emptyDatasourcePreferences(), access: testAccess(datedTables) }, tables: datedTables }) }
    const assistant = new WorkspaceAssistant(datedSources, () => new ConfiguredWorkspaceModel({
        provider: "deepseek", apiKey: "local-only", model: "deepseek-chat", baseUrl: "https://local.invalid",
    }), { transformTickets: tickets })
    let proposal: TransformProposal | undefined
    const blocks = await assistant.turn(input, { ...options, onProposal: (value) => { proposal = value } })
    assert.deepEqual(toolSets, [plannerTools, ["write_transform"]])
    assert.ok(proposal)
    assert.equal(proposal.candidate.source, source)
    assert.equal(proposal.candidate.componentId, table.id)
    assert.deepEqual(proposal.candidate.spec, { version: 1, kind: "browser-js", target: "email", scope: "row", output: "text",
        fields: ["email", "name", "visible"] })
    assert.equal(blocks.length, 1)
    assert.ok(blocks[0]?.kind === "text" && blocks[0].privateContext && !blocks[0].text.includes(source))
    const envelope = { requestId: input.requestId, traceId: randomUUID(), blocks, proposal }
    assert.ok(assistantResponseSchema.safeParse(envelope).success)
    for (const invalid of [
        [...blocks, { kind: "draft", mode: "edit", document: current }],
        [{ kind: "text", text: "保存成功", refs: [] }],
        [{ kind: "text", text: source, refs: [], privateContext: true }],
        [{ kind: "question", text: "？", privateContext: true, options: [] }],
    ]) assert.ok(!assistantResponseSchema.safeParse({ ...envelope, blocks: invalid }).success)
    const request = { ref: proposal.ref, code: "syntax_invalid" as const }
    const repaired = await tickets.repair(request, actor, new AbortController().signal)
    assert.deepEqual(toolSets[2], ["write_transform"])
    assert.equal(repaired.candidate.source, second)
    assert.deepEqual(repaired.candidate.spec, proposal.candidate.spec)
    assert.equal(repaired.candidate.componentId, proposal.candidate.componentId)
    assert.equal(bodies.length, 3)
    assert.match(bodies[0]!, /private-filter/)
    assert.ok(bodies.slice(1).every((body) => !/private-filter/.test(body)))
    assert.ok(bodies.every((body) => !/private-label|private-key|local-only|1997-11-1[56]/.test(body)))
    assert.match(bodies[2]!, /syntax_invalid/)
    await assert.rejects(tickets.repair(request, actor, new AbortController().signal))
    await assert.rejects(tickets.repair({ ...request, ref: repaired.ref }, actor, new AbortController().signal))
    assert.equal(bodies.length, 3)
    await assistant.turn(input, { ...options, onProposal: () => {} })
    assert.deepEqual(toolSets.slice(3), [plannerTools, ["write_transform"]])
    assert.notEqual(ref(plans[0]!, "email"), ref(plans[1]!, "email"))
})

test("without negotiation, candidate receiver, both switches or an authorized target, never advertise the script tool", async (t) => {
    enableTransformProposals(t)
    const assistant = new WorkspaceAssistant(sources, () => ({
        request: noTools,
        async planEdit(context, { tools }) {
            assert.ok(!Object.hasOwn(tools, "plan_transform"))
            assert.ok(!Object.hasOwn(context as object, "transformTargets"))
            return toolCall("plan_workspace", { actions: [{ kind: "rename", targetId: table.id, title: "新清单" }] })
        },
    }), { transformTickets: new TransformTickets() })
    const onProposal = () => assert.fail("Unexpected script response")
    await assistant.turn(input, options)
    await assistant.turn(input, { ...turnOptions, onProposal })
    for (const key of ["SHURIVA_BROWSER_TRANSFORMS", "SHURIVA_BROWSER_TRANSFORMS_AI"]) {
        delete process.env[key]
        const blocks = await assistant.turn(input, { ...options, onProposal })
        assert.equal(blocks[0]?.kind, "draft")
        process.env[key] = "1"
    }
})

test("native transform planning rejects invalid arguments inside the private context", async t => {
    enableTransformProposals(t)
    let calls = 0
    t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, init: RequestInit) => {
        const body = String(init.body)
        assert.doesNotMatch(body, /private-unused-value/)
        assert.ok(body.includes('"name":"plan_transform"'))
        calls++
        return Response.json(chatToolReply({ delivery: calls === 1 ? { goal: "edit", requirements: [{ requirement: "调整显示脚本" }] } : undefined,
            source: "private-unused-value" }, "plan_transform"))
    })
    const assistant = new WorkspaceAssistant(sources, () => new ConfiguredWorkspaceModel({
        provider: "deepseek", apiKey: "local-only", model: "deepseek-chat", baseUrl: "https://local.invalid",
    }), { transformTickets: new TransformTickets() })
    const [question] = await assistant.turn(input, { ...options, onProposal: () => assert.fail("unexpected proposal") })
    assert.ok(question?.kind === "question" && question.privateContext && !question.choicesRef)
    assert.doesNotMatch(question.text, /private-unused-value/)
    assert.ok(calls >= 2)
})

test("native script planning and generation use precise private feedback without replaying rejected code", async t => {
    enableTransformProposals(t)
    const requests: string[] = []
    t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, init: RequestInit) => {
        const raw = String(init.body)
        assert.doesNotMatch(raw, /private-code|private-label|private-key|bad-ref_/)
        const body = JSON.parse(raw)
        const prompt = JSON.parse(body.messages.at(-1).content)
        requests.push(prompt.purpose)
        if (prompt.purpose === "edit_plan") {
            if (requests.length === 1) return Response.json(chatToolReply({ delivery: { goal: "edit", requirements: [{ requirement }] },
                requirement, targetRef: "bad-ref_", scope: "row", output: "text" }, "plan_transform"))
            assert.deepEqual(prompt.validation[0].path, ["targetRef"])
            return Response.json(chatToolReply({ requirement, targetRef: ref(prompt, "email"), scope: "row", output: "text" }, "plan_transform"))
        }
        assert.equal(prompt.purpose, "write_transform")
        assert.deepEqual(body.tools.map((tool: { function: { name: string } }) => tool.function.name), ["write_transform"])
        if (requests.length === 3) return Response.json(chatToolReply({ source: "private-code\0" }, "write_transform"))
        assert.deepEqual(prompt.validation[0].path, ["source"])
        return Response.json(chatToolReply({ source }, "write_transform"))
    })
    const assistant = new WorkspaceAssistant(sources, () => new ConfiguredWorkspaceModel({
        provider: "deepseek", apiKey: "local-only", model: "deepseek-chat", baseUrl: "https://local.invalid",
    }), { transformTickets: new TransformTickets() })
    let proposal: TransformProposal | undefined
    const [block] = await assistant.turn(input, { ...options, onProposal: value => { proposal = value } })
    assert.deepEqual(requests, ["edit_plan", "edit_plan", "write_transform", "write_transform"])
    assert.equal(proposal?.candidate.spec.target, "email")
    assert.equal(proposal?.candidate.source, source)
    assert.ok(block?.kind === "text" && block.privateContext)
})

test("a script correction may directly change the provisional target within the same authorized scope", async t => {
    enableTransformProposals(t)
    let calls = 0
    const assistant = new WorkspaceAssistant(sources, () => ({
        request: noTools,
        async planEdit(context) {
            const prompt = context as Planner
            if (prompt.purpose !== "edit_plan") return toolCall("write_transform", { source })
            calls++
            return toolCall("plan_transform", { requirement, targetRef: ref(prompt, calls === 1 ? "email" : "name"),
                scope: "row", output: calls === 1 ? "number" : "text" })
        },
    }), { transformTickets: new TransformTickets() })
    let selected: string | undefined
    const [reply] = await assistant.turn(input, { ...options, onProposal(p) { selected = p.candidate.spec.target } })
    assert.ok(reply?.kind === "text" && reply.privateContext)
    assert.equal(selected, "name")
    assert.equal(calls, 2)
})

test("explicit replanning cannot widen the user's component scope", async t => {
    enableTransformProposals(t)
    const tickets = new TransformTickets()
    t.after(() => tickets.dispose())
    let plan = 0
    const assistant = new WorkspaceAssistant(sources, () => ({
        request: noTools,
        async planEdit(context, { tools }) {
            const prompt = context as Planner
            if (prompt.purpose !== "edit_plan") return toolCall("write_transform", { source })
            assert.deepEqual(prompt.transformTargets.map(target => target.title), [table.title])
            if (++plan === 1) return toolCall("plan_transform", {
                requirement, targetRef: ref(prompt, "email"), scope: "row", output: "number",
            })
            if (plan === 2) {
                assert.ok(tools.replan)
                return toolCall("replan", {})
            }
            return toolCall("plan_transform", { requirement: "显示姓名", targetRef: ref(prompt, "name"), scope: "row", output: "text" })
        },
    }), { transformTickets: tickets })
    const request = assistantInput({ current, datasourceIds: [datasourceId], instruction, targetComponentId: table.id })
    const proposals: TransformProposal[] = []
    await assistant.turn(request, { ...options, onProposal: item => proposals.push(item) })
    assert.equal(plan, 3)
    assert.equal(proposals.length, 1)
    assert.equal(proposals[0]?.candidate.componentId, table.id)
    assert.equal(proposals[0]?.candidate.spec.target, "name")
})

test("a deferred script correction rejects a question and can repair malformed sources without replaying code", async t => {
    enableTransformProposals(t)
    const tickets = new TransformTickets()
    t.after(() => tickets.dispose())
    let refId = ""
    let repairs = 0
    const assistant = new WorkspaceAssistant(sources, () => ({
        request: noTools,
        async planEdit(context) {
            const task = context as Planner & { diagnostic?: string; validation?: { path: string[]; tool: string }[] }
            if (task.purpose === "edit_plan") return toolCall("plan_transform", {
                requirement: "显示邮箱前两位", targetRef: ref(task, "email"), scope: "value", output: "text",
            })
            assert.doesNotMatch(JSON.stringify(context), /private-/)
            if (!task.diagnostic) return toolCall("write_transform", { source })
            assert.equal(task.diagnostic, "syntax_invalid")
            if (repairs) {
                assert.equal(task.validation?.[0]?.tool, "write_transform")
                assert.deepEqual(task.validation?.[0]?.path, ["source"])
            }
            repairs++
            if (repairs === 1) return toolCall("write_transform", { question: "private-question" })
            return toolCall("write_transform", { source: repairs < 5 ? "private-code\0" + repairs : second })
        },
    }), { transformTickets: tickets })
    await assistant.turn(input, { ...options, onProposal: proposal => { refId = proposal.ref } })
    const request = { ref: refId, code: "syntax_invalid" as const }
    const repaired = await tickets.repair(request, actor, new AbortController().signal)
    assert.equal(repairs, 5)
    assert.equal(repaired.candidate.source, second)
    await assert.rejects(tickets.repair(request, actor, new AbortController().signal))
    assert.equal(repairs, 5)
})

test("synthetic examples stay separate from drafts and subsequent source repairs validate inputs and results", async t => {
    enableTransformProposals(t)
    const tickets = new TransformTickets()
    const dialogues = new DialogueReferences()
    t.after(() => tickets.dispose())
    const example = { inputs: [{ email: "synthetic-value" }, { email: null }], expected: ["sy", null] }
    const corrected = { inputs: [{ email: "alternate-fixture" }], expected: ["al"] }
    assert.equal(writeTransformSchema.safeParse({ blocked: "missing_input", example }).success, false)
    assert.equal(writeTransformSchema.safeParse({ source, example: { ...example, expected: [] } }).success, false)
    let writes = 0
    let refId: string | undefined
    let dialogue: string | undefined
    const assistant = new WorkspaceAssistant(sources, () => ({
        request: noTools,
        async planEdit(raw) {
            const context = raw as Planner & { diagnostic?: string; validation?: { path: string[] }[] }
            if (context.purpose === "edit_plan") return toolCall("plan_transform", {
                targetRef: ref(context, "email"), scope: "value", output: "text", requirement: "显示前两位",
            })
            assert.doesNotMatch(JSON.stringify(raw), /synthetic-value|alternate-fixture|private-|notAvailable/)
            writes++
            if (writes === 1) return toolCall("write_transform", { source, example: { inputs: [{ notAvailable: "private-test" }] } })
            if (writes === 2) {
                assert.deepEqual(context.validation?.[0]?.path, ["example", "inputs"])
                return toolCall("write_transform", { source, example: { ...example, expected: [1, null] } })
            }
            if (writes === 3) {
                assert.deepEqual(context.validation?.[0]?.path, ["example", "expected"])
                return toolCall("write_transform", { source, example })
            }
            assert.equal(context.diagnostic, "contract_invalid")
            return toolCall("write_transform", { source: second, example: corrected })
        },
    }), { transformTickets: tickets, dialogues })
    const blocks = await assistant.turn({ ...input, conversationId: randomUUID() }, { ...options,
        onProposal(proposal) {
            refId = proposal.ref
            assert.deepEqual(proposal.example, example)
            assert.ok(!("example" in proposal.candidate))
        }, onDialogue(ref) { dialogue = ref },
    })
    assert.ok(refId && dialogue)
    assert.doesNotMatch(JSON.stringify([blocks, dialogues.read(options.session, dialogue).dialogue]), /synthetic-value|private-/)
    const repaired = await tickets.repair({ ref: refId, code: "contract_invalid" }, actor, new AbortController().signal)
    assert.deepEqual(repaired.example, corrected)
    assert.equal(repaired.candidate.source, second)
    assert.equal(writes, 4)
})

test("invalid targets or model-supplied input lists fail before writing any source", async (t) => {
    enableTransformProposals(t)
    const attempts = [
        () => ({ targetRef: "bad-ref_" }),
        () => ({ requirement: undefined }),
        () => ({ requirement: "private-filter" }),
        () => ({ lookup: true }),
        () => ({ requirement: datasourceId }),
        (p: Planner) => ({ extraRefs: [ref(p, "name", 1)] }),
        (p: Planner) => ({ extraRefs: [ref(p, "name")] }),
        () => ({ inputs: ["email", "hidden"] }),
        () => ({ fields: ["email", "hidden"] }),
        () => ({ fields: ["email", "email"] }),
        () => ({ fields: ["name", "email"] }),
        (p: Planner) => ({ additional: [{ targetRef: ref(p, "email"), scope: "row", output: "text", requirement }] }),
        (p: Planner) => ({ additional: [{ targetRef: ref(p, "name"), scope: "row", output: "text", fields: ["name", "hidden"], requirement }] }),
        () => ({ output: "number" }),
        () => ({ source }),
    ]
    for (const unsafe of attempts) {
        let calls = 0
        const assistant = new WorkspaceAssistant(sources, () => ({
            request: explainScriptFailure,
            async planEdit(context) {
                calls++
                const p = context as Planner
                assert.equal(p.purpose, "edit_plan")
                if (calls > 1) assert.ok("validation" in p)
                return toolCall("plan_transform", { requirement, targetRef: ref(p, "email"), scope: "row", output: "text", ...unsafe(p) })
            },
        }), { transformTickets: new TransformTickets() })
        const [question] = await assistant.turn(input, { ...options, onProposal: () => assert.fail("unexpected candidate") })
        assert.ok(question?.kind === "text" && question.modelText && question.privateContext && question.blocked)
        assert.equal(calls, 3, "first request plus two identical invalid attempts")
    }
})

test("existing script IDs, digests and protected rules are not sent, and ambiguity cannot generate a draft", async (t) => {
    enableTransformProposals(t)
    const bound = structuredClone(current)
    const component = bound.components[0]!
    assert.ok(component.type === "table")
    const spec = { version: 1, kind: "browser-js", scope: "value", output: "text", target: "email" } as const
    const query = bound.queries[0]!
    const binding = {
        ...spec, id: randomUUID(), digest: "a".repeat(43),
        bindingFingerprint: transformFingerprint(component, query, spec, "sqlite", resolveQueryTable(query, tables, "sqlite")),
    }
    component.transforms = [binding]
    const assistant = new WorkspaceAssistant(sources, () => ({
        request: noTools,
        async planEdit(context) {
            const p = context as Planner
            for (const secret of [binding.id, binding.digest, binding.bindingFingerprint, "private-key", "private-label"]) {
                assert.ok(!JSON.stringify(context).includes(secret))
            }
            if (p.purpose === "edit_plan") {
                assert.match(JSON.stringify(context), /private-filter/)
                if ("validation" in p) return { kind: "finish", blocks: [{ kind: "question", text: "请补充尚未说明的保留规则。", options: [] }] }
                return toolCall("plan_transform", { requirement, targetRef: ref(p, "email"), output: "text", scope: "value" })
            }
            assert.doesNotMatch(JSON.stringify(context), /private-filter/)
            return toolCall("write_transform", { blocked: "missing_rule" })
        },
    }), { transformTickets: new TransformTickets() })
    const blocks = await assistant.turn({ ...input, editor: {
        kind: "saved", document: bound, localRevision: 0, workspaceId: randomUUID(), revision: 1,
    } }, { ...options, onProposal: () => assert.fail("ambiguous candidate") })
    assert.ok(blocks.length === 1 && blocks[0]?.kind === "question" && blocks[0].privateContext)
})

test("automatic table inputs exclude hidden, non-scalar and scripted siblings", async (t) => {
    enableTransformProposals(t)
    const records = [{ name: "accounts", columns: [...columns, { name: "file", type: "BLOB" }] }]
    const document = workspaceDocumentSchema.parse({
        version: 2, title: "账户", queries: [{ ...query, fields: [...query.fields, "file"], sql: query.sql.replace("hidden FROM", "hidden, file FROM") }],
        components: [{ ...table, columns: [...table.columns, { field: "visible", hidden: true }] }],
    })
    const component = document.components[0]!
    assert.ok(component.type === "table")
    const spec = { version: 1, kind: "browser-js", scope: "row", target: "email", output: "text" } as const
    const q = document.queries[0]!
    component.transforms = [{ ...spec, id: randomUUID(), digest: "b".repeat(43),
        bindingFingerprint: transformFingerprint(component, q, spec, "sqlite", resolveQueryTable(q, records, "sqlite")) }]
    const assistant = new WorkspaceAssistant({ ...sources, describe: async () => ({
        tables: records, warnings: [], preferences: { ...emptyDatasourcePreferences(), access: testAccess(records) },
    }) }, () => ({
        request: noTools,
        async planEdit(context) {
            const p = context as Planner
            if (p.purpose === "edit_plan") return toolCall("plan_transform", { requirement: "只显示姓名", targetRef: ref(p, "name"), scope: "row", output: "text" })
            assert.deepEqual((context as { inputs: { name: string }[] }).inputs.map(({ name }) => name), ["name"])
            return toolCall("write_transform", { source })
        },
    }), { transformTickets: new TransformTickets() })
    let proposal: TransformProposal | undefined
    await assistant.turn({ ...input, editor: {
        kind: "saved", document, localRevision: 0, workspaceId: randomUUID(), revision: 1,
    } }, { ...options, onProposal: (result) => { proposal = result } })
    assert.deepEqual(proposal?.candidate.spec, { version: 1, kind: "browser-js", target: "name", scope: "row", output: "text", fields: ["name"] })
})

test("metric row proposals automatically read other authorized outputs, value sees only its own field", async (t) => {
    enableTransformProposals(t)
    const document = workspaceDocumentSchema.parse({
        version: 2, title: "账户", queries: [{
            id: "q",
            datasourceId,
            table: "accounts",
            fields: ["total", "withEmail"],
            operation: { id: "data.query", version: 2 } as const,
            sql: "SELECT COUNT(name) AS total, COUNT(email) AS withEmail FROM accounts",
            annotations: { measures: [{ fn: "count", field: "name", as: "total" }, { fn: "count", field: "email", as: "withEmail" }] },
        }],
        components: [{ type: "metric", id: "m", title: "有邮箱的用户数", queryId: "q", field: "withEmail" }],
    })
    const task = assistantInput({ current: document, instruction: "处理指标显示", datasourceIds: [datasourceId] })
    for (const scope of ["value", "row"]) {
        const expected = scope === "value" ? ["withEmail"] : ["withEmail", "total"]
        const assistant = new WorkspaceAssistant(sources, () => ({
            request: noTools,
            async planEdit(context) {
                const p = context as Planner
                if (p.purpose === "edit_plan") {
                    const extra = p.transformTargets[0]!.fields.find((field) => field.name === "total")
                    assert.ok(extra && "inputOnly" in extra && extra.inputOnly)
                    return toolCall("plan_transform", { requirement: "显示关联邮箱", targetRef: ref(p, "withEmail"), scope, output: "text" })
                }
                assert.deepEqual((context as { inputs: { name: string }[] }).inputs.map(({ name }) => name), expected)
                return toolCall("write_transform", { source })
            },
        }), { transformTickets: new TransformTickets() })
        let proposal: TransformProposal | undefined
        await assistant.turn(task, { ...options, onProposal: (result) => { proposal = result } })
        assert.deepEqual(proposal?.candidate.spec, { version: 1, kind: "browser-js", target: "withEmail", scope, output: "text",
            ...(scope === "row" && { fields: expected }) })
    }
})

test("scatter X and grouped chart axes are available to the script planner", async (t) => {
    enableTransformProposals(t)
    const chart = { type: "chart", id: "points", title: "分布", queryId: "q", chartType: "scatter", xField: "x", yField: "y" }
    const document = workspaceDocumentSchema.parse({
        version: 2, title: "图表", components: [chart, { ...chart, id: "month", queryId: "trend", title: "月趋势",
            chartType: "line", xField: "period", yField: "total", time: { unit: "month" } }],
        queries: [
            { id: "q", datasourceId, table: "records", fields: ["x", "y"], operation: { id: "data.query", version: 2 } as const, sql: "SELECT x, y FROM records" },
            {
                id: "trend",
                datasourceId,
                table: "records",
                fields: ["period", "total"],
                operation: { id: "data.query", version: 2 } as const,
                sql: "SELECT DATE(created) AS period, COUNT(y) AS total FROM records GROUP BY DATE(created)",
                timeAxis: { field: "created", unit: "day", as: "period" },
                annotations: { measures: [{ fn: "count", field: "y", as: "total" }], dimensions: ["period"] },
            },
        ],
    })
    const records = { name: "records", columns: [
        { name: "x", type: "INTEGER" }, { name: "y", type: "INTEGER" }, { name: "created", type: "DATETIME" },
    ] }
    const assistant = new WorkspaceAssistant({ ...sources, describe: async () => ({
        tables: [records], warnings: [], preferences: { ...emptyDatasourcePreferences(), access: testAccess([records]) },
    }) }, () => ({
        request: noTools,
        async planEdit(context) {
            const p = context as Planner
            assert.equal(p.purpose, "edit_plan")
            assert.deepEqual(p.transformTargets.map((target) => target.title), ["分布", "月趋势"])
            assert.deepEqual(p.transformTargets[0]!.fields.map((field) => [field.name, "inputOnly" in field && field.inputOnly]),
                [["x", false], ["y", false]])
            return toolCall("plan_workspace", { actions: [{ kind: "unsupported", reason: "请说明横轴效果。" }] })
        },
    }), { transformTickets: new TransformTickets() })
    const task = assistantInput({ current: document, instruction: "调整散点图横轴的显示脚本", datasourceIds: [datasourceId] })
    const blocks = await assistant.turn(task, { ...options, onProposal: () => assert.fail("unexpected candidate") })
    assert.equal(blocks[0]?.kind, "text")
})

test("script planning excludes private point views and keeps independent targets", async t => {
    enableTransformProposals(t)
    const document = workspaceDocumentSchema.parse({
        version: 2, title: "账户", queries: [{ ...query, identity: "name" }, { ...query, id: "private", filters: [] }, {
            id: "groups",
            datasourceId,
            table: "accounts",
            fields: ["visible", "total"],
            operation: { id: "data.query", version: 2 } as const,
            sql: "SELECT visible, COUNT(name) AS total FROM accounts GROUP BY visible",
            annotations: { measures: [{ fn: "count", field: "name", as: "total" }], dimensions: ["visible"] },
        }],
        components: [
            { type: "chart", id: "chart", title: "分组", chartType: "bar", xField: "visible", yField: "total",
                queryId: "groups" },
            { type: "table", id: "inside", title: "私有明细", queryId: "private",
                subview: { ownerId: "chart", event: "point", mode: "drawer", title: "私有明细" } },
            table, { ...detail, rowFrom: { componentId: table.id, keyField: "name" } },
            { ...detail, id: "independent", title: "独立详情" },
        ],
    })
    const accounts = { name: "accounts", columns: columns.map(c => c.name === "name" ? { ...c, primaryKeyPosition: 1 } : c) }
    const assistant = new WorkspaceAssistant({ ...sources, describe: async () => ({
        tables: [accounts], warnings: [], preferences: { ...emptyDatasourcePreferences(), access: testAccess([accounts]) },
    }) }, () => ({
        request: noTools,
        async planEdit(context) {
            const [chart, ...targets] = (context as Planner).transformTargets
            assert.equal(chart?.title, "分组")
            assert.deepEqual(targets.map(target => target.title), [table.title, detail.title, "独立详情"])
            // These three components share a query, but visibility and handles are component-local.
            assert.deepEqual(targets.map(target => target.fields.some(field => field.name === "hidden")), [false, true, true])
            const emailRefs = targets.map(target => target.fields.find(field => field.name === "email")!.ref)
            assert.equal(new Set(emailRefs).size, targets.length)
            for (const target of targets.slice(0, 2)) {
                assert.deepEqual(target.fields.filter(f => "inputOnly" in f && f.inputOnly).map(f => f.name), [])
                assert.ok(target.fields.some(f => f.name === "email" && !("inputOnly" in f)))
            }
            return toolCall("plan_workspace", { actions: [{ kind: "unsupported", reason: "请确认修改字段。" }] })
        },
    }), { transformTickets: new TransformTickets() })
    const task = assistantInput({ current: document, datasourceIds: [datasourceId], instruction })
    const blocks = await assistant.turn(task, { ...options, onProposal: () => assert.fail("unexpected candidate") })
    assert.equal(blocks[0]?.kind, "text")
})

test("chart proposals can read the full query by name but cannot target non-axis inputs or read outside that query", async (t) => {
    enableTransformProposals(t)
    const fields = ["signupCount", "x", "index", "注册 人数", ...Array.from({ length: 96 }, (_, i) => "metric" + i)]
    const records = { name: "records", columns: [...fields, "unselected"].map((name) => ({
        name, type: name === "注册 人数" ? "TEXT" : "INTEGER",
    })) }
    const document = workspaceDocumentSchema.parse({
        version: 2, title: "图表", queries: [{ id: "q", datasourceId, table: records.name, fields, operation: query.operation, sql: 'SELECT "' + fields.join('", "') + '" FROM records' }],
        components: [{ type: "chart", id: "points", title: "分布", queryId: "q", chartType: "scatter", xField: "x", yField: "signupCount" }],
    })
    const task = assistantInput({ current: document, instruction: "用显示脚本处理本页所有输出字段", datasourceIds: [datasourceId] })
    for (const target of ["注册 人数", "signupCount"]) {
        let calls = 0
        const assistant = new WorkspaceAssistant({ ...sources, describe: async () => ({
            tables: [records], warnings: [], preferences: { ...emptyDatasourcePreferences(), access: testAccess([records]) },
        }) }, () => ({
            request: explainScriptFailure,
            async planEdit(context) {
                calls++
                const p = context as Planner
                if (p.purpose === "edit_plan") {
                    const { results } = context as { results: { data: Planner & { nextCursor: number | null } }[] }
                    const cursor = results.length ? results.at(-1)!.data.nextCursor : 0
                    if (cursor !== null) return toolCall("describe_workspace", { catalog: "transform", componentId: "points", cursor })
                    const available = results.flatMap(page => page.data.transformTargets[0]!.fields)
                    assert.deepEqual(available.map((field) => field.name), fields)
                    const extra = available.find((field) => field.name === "注册 人数")!
                    assert.deepEqual(JSON.parse(JSON.stringify(extra)), { name: "注册 人数", type: "text", ref: extra.ref, inputOnly: true })
                    return toolCall("plan_transform", { requirement: "统计当前页", targetRef: ref(results[0]!.data, target), scope: "page", output: "number" })
                }
                const prompt = context as { purpose: string; inputs: { name: string }[] }
                assert.equal(target, "signupCount")
                assert.equal(prompt.purpose, "write_transform")
                assert.deepEqual(prompt.inputs.map((input) => input.name), fields)
                assert.ok(prompt.inputs.every((input) => !("slot" in input)))
                return toolCall("write_transform", { source: "function(rows) { return rows.map(function(row, index) { return { index, value: row.signupCount } }) }" })
            },
        }), { transformTickets: new TransformTickets() })
        let proposal: TransformProposal | undefined
        const response = assistant.turn(task, { ...options, onProposal: (result) => { proposal = result } })
        if (target === "signupCount") {
            await response
            assert.equal(calls, 5)
            assert.deepEqual(proposal?.candidate.spec, { version: 1, kind: "browser-js", target, scope: "page", output: "number", fields })
        } else {
            const [question] = await response
            assert.ok(question?.kind === "text" && question.modelText && question.privateContext && question.blocked)
            assert.equal(calls, 6)
            assert.equal(proposal, undefined)
        }
    }
})

test("a conditional display is proposed through a script, legacy rule corrected before dispatch", async t => {
    enableTransformProposals(t)
    const instruction = "姓名为空时显示暂无"
    const fallback = "input => input == null || input === '' ? '暂无' : String(input)"
    for (const script of [false, true]) {
        const tickets = new TransformTickets()
        t.after(() => tickets.dispose())
        const proposals: TransformProposal[] = []
        const assistant = new WorkspaceAssistant(sources, () => ({
            request: noTools,
            async planEdit(context, { tools }) {
                const prompt = context as Planner | { purpose: "write_transform" }
                if (prompt.purpose === "write_transform") return toolCall("write_transform", { source: fallback })
                assert.ok(tools.plan_workspace && tools.plan_transform)
                if (script || "validation" in prompt) return toolCall("plan_transform", { requirement: instruction,
                    targetRef: ref(prompt, "name"), scope: "value", output: "text" })
                return toolCall("plan_workspace", { actions: [{ kind: "displayRule", operation: "add", targetId: table.id,
                    field: "name", conditions: [{ operator: "isEmpty" }], result: "暂无" }] })
            },
        }), { transformTickets: tickets })
        const [result] = await assistant.turn({ ...input, instruction }, { ...options, onProposal(p) { proposals.push(p) } })
        assert.equal(proposals.length, 1)
        assert.partialDeepStrictEqual(proposals[0]!.candidate, { componentId: table.id, spec: { target: "name" }, source: fallback })
        assert.equal(result?.kind, "text")
    }
})

test("a blocked script returns only a controlled reason and lets the planner explain the specific failure", async t => {
    enableTransformProposals(t)
    for (const invalid of [{}, { source, blocked: "unsupported" }, { blocked: "private-message" }, { question: "private-question" }]) {
        assert.equal(writeTransformSchema.safeParse(invalid).success, false)
    }
    const instruction = "姓名为空时显示暂无"
    for (const blocked of transformBlockSchema.options) {
        assert.equal(repairTransformSchema.safeParse({ blocked }).success, false)
        const tasks: string[] = []
        const explanation = "脚本方案缺少处理条件，未生成脚本或修改工作台。"
        const assistant = new WorkspaceAssistant(sources, () => ({
            request: noTools,
            async planEdit(context, { tools, allowFinish }) {
                const prompt = context as Planner & { validation?: unknown[] }
                tasks.push(prompt.purpose)
                assert.doesNotMatch(JSON.stringify(context), /private-key|private-label|private-question|private-first-candidate/)
                if (prompt.purpose !== "edit_plan") {
                    assert.equal(tasks.length, 2)
                    assert.deepEqual(Object.keys(tools), ["write_transform"])
                    assert.doesNotMatch(JSON.stringify(context), /private-filter/)
                    return toolCall("write_transform", { blocked })
                }
                const plan = { requirement: instruction, targetRef: ref(prompt, "name"), output: "text", scope: "value" }
                if (tasks.length === 1) return toolCall("plan_transform", {
                    ...plan, delivery: { goal: "edit", requirements: [{ requirement: instruction }] },
                })
                assert.ok(allowFinish && tools.plan_workspace && tools.propose_workspace)
                assert.partialDeepStrictEqual(prompt.validation?.[0], { tool: "plan_transform",
                    code: "invalid_transform", path: ["blocked"], constraint: { transformBlocked: blocked } })
                if (blocked === "missing_input" && tasks.length === 3) return toolCall("plan_transform", plan)
                return { kind: "finish", blocks: [{ kind: "explanation", text: explanation }] }
            },
        }), { transformTickets: new TransformTickets() })
        const [result] = await assistant.turn({ ...input, instruction }, { ...options, onProposal: () => assert.fail("no script") })
        assert.equal(tasks.filter(task => task === "write_transform").length, 1)
        assert.equal(tasks.length, blocked === "missing_input" ? 4 : 3)
        assert.partialDeepStrictEqual(result, { kind: "text", modelText: true, text: explanation, privateContext: true })
    }
})

test("private script or label output can be regenerated without repeating payloads or evading stall limits", async t => {
    enableTransformProposals(t)
    for (const script of [true, false]) {
        let plans = 0
        let generations = 0
        const instruction = "调整列表展示"
        const assistant = new WorkspaceAssistant(sources, () => ({
            async request(context, opts) {
                assert.equal(opts.finishMode, "explanation")
                assert.deepEqual(opts.tools, {})
                assert.doesNotMatch(JSON.stringify(context), /private-question|private-name|private-ref/)
                return { kind: "finish", blocks: [{ kind: "explanation", text: "专项结果未通过校验，保留原设置。" }] }
            },
            async planEdit(context) {
                const p = context as Planner & { validation?: unknown[] }
                assert.doesNotMatch(JSON.stringify(context), /private-question|private-name|private-ref/)
                if (p.purpose !== "edit_plan") {
                    generations++
                    return script ? toolCall("write_transform", { question: "private-question" }) :
                        toolCall("name_fields", { labels: [{ ref: "private-ref", label: "private-name" }] })
                }
                plans++
                if (plans > 1) assert.partialDeepStrictEqual(p.validation?.[0], script
                    ? { tool: "write_transform", code: "invalid_transform" } : { tool: "name_fields", code: "label_refs" })
                assert.ok(plans < 3)
                const delivery = { goal: "edit", requirements: [{ requirement: instruction }] }
                return script
                    ? toolCall("plan_transform", { delivery, requirement, targetRef: ref(p, "email"), output: "text", scope: "row" })
                    : toolCall("plan_workspace", { delivery, actions: [{ kind: "tableColumns", targetId: table.id, language: "zh" }] })
            },
        }), { transformTickets: new TransformTickets() })
        const blocks = await assistant.turn({ ...input, instruction }, { ...options, onProposal: () => assert.fail("invalid script") })
        assert.equal(plans, 2)
        assert.equal(generations, 4)
        assert.partialDeepStrictEqual(blocks, [{ kind: "text", modelText: true, privateContext: true }])
        assert.doesNotMatch(JSON.stringify(blocks), /private-/)
    }
})

for (const malformed of [false, true]) test("with correction disabled the isolated explanation receives " +
    (malformed ? "a script contract failure" : "a specialist blocker"), async t => {
    enableTransformProposals(t)
    const text = malformed ? "脚本格式未通过校验，未生成提案。" : "缺少取值映射，无法生成显示脚本，工作台未改动。"
    let explained = 0
    const assistant = new WorkspaceAssistant(sources, () => ({
        async planEdit(context) {
            const p = context as Planner
            return p.purpose === "edit_plan"
                ? toolCall("plan_transform", { targetRef: ref(p, "email"), scope: "value", output: "text", requirement })
                : toolCall("write_transform", malformed ? { question: "private-question" } : { blocked: "missing_mapping" })
        },
        async request(context, request) {
            explained++
            assert.equal(request.finishMode, "explanation")
            assert.deepEqual(request.tools, {})
            assert.partialDeepStrictEqual(context, { purpose: "explain_failure", failedCheck: malformed
                ? { tool: "write_transform", code: "invalid_transform" }
                : { tool: "plan_transform", code: "invalid_transform", transformBlocked: "missing_mapping" } })
            assert.doesNotMatch(JSON.stringify(context), /private-|instruction|targetRef|accounts-table|email|sourceId/)
            return { kind: "finish", blocks: [{ kind: "explanation", text }] }
        },
    }), { limits: { ...defaultAssistantLimits, repairs: 0 }, transformTickets: new TransformTickets() })
    const blocks = await assistant.turn(input, { ...options, onProposal: () => assert.fail("blocked proposal") })
    assert.equal(explained, 1)
    assert.partialDeepStrictEqual(blocks, [{ kind: "text", modelText: true, privateContext: true, text }])
})

test("a display-only capability limit can be explained without querying or writing a script", async (t) => {
    enableTransformProposals(t)
    let calls = 0
    const reason = "当前页显示结果无法代表全库，请对授权字段执行分组查询。"
    const assistant = new WorkspaceAssistant(sources, () => ({
        request: noTools,
        async planEdit(context) {
            calls++
            assert.equal((context as Planner).purpose, "edit_plan")
            return toolCall("plan_workspace", { actions: [{ kind: "unsupported", reason }] })
        },
    }), { transformTickets: new TransformTickets() })
    const blocks = await assistant.turn({ ...input, instruction: "仅凭这一页的显示脚本能统计全库吗？" },
        { ...options, onProposal: () => assert.fail("unexpected candidate") })
    assert.equal(calls, 1)
    assert.equal(blocks.length, 1)
    assert.ok(blocks[0]?.kind === "text" && blocks[0].text.includes(reason))
})

test("clarifying a script on a wide authorized query stays within the assistant response limit", async (t) => {
    enableTransformProposals(t)
    const fields = ["email", ...Array.from({ length: 99 }, (_, i) => "field_" + i + "_".repeat(70))]
    const metadata = [{ name: query.table, columns: fields.map((name) => ({ name, type: "TEXT" })) }]
    const document = workspaceDocumentSchema.parse({
        version: 2, title: "宽表", queries: [{ ...query, filters: [], fields, sql: "SELECT " + fields.join(",") + " FROM accounts", parameters: undefined }], components: [{ ...table, columns: undefined }],
    })
    const component = document.components[0]!
    assert.ok(component.type === "table")
    const wide = document.queries[0]!
    const spec = { version: 1, kind: "browser-js", scope: "row", output: "text", target: "email" } as const
    component.transforms = [{ ...spec, id: randomUUID(), digest: "b".repeat(43),
        bindingFingerprint: transformFingerprint(component, wide, spec, "sqlite", resolveQueryTable(wide, metadata, "sqlite")) }]
    const assistant = new WorkspaceAssistant({
        ...sources, describe: async () => ({ tables: metadata, warnings: [], preferences: { ...emptyDatasourcePreferences(), access: testAccess(metadata) } }),
    }, () => ({
        request: noTools,
        async planEdit(context) {
            const { results, purpose, validation } = context as { results: { data: Planner }[]; purpose: string; validation?: unknown[] }
            if (purpose === "write_transform") return toolCall("write_transform", { blocked: "missing_rule" })
            if (validation?.length) return { kind: "finish", blocks: [{ kind: "question", text: "同一行需要保留哪项既有规则？", options: [] }] }
            if (!results.length) return toolCall("describe_workspace", { catalog: "transform", componentId: component.id, field: "email" })
            return toolCall("plan_transform", { requirement: "保留已有算法", targetRef: ref(results[0]!.data, "email"), output: "text",
                scope: "row", existingIntent: "preserve_unknown" })
        },
    }), { transformTickets: new TransformTickets() })
    const editor = { kind: "saved" as const, document, localRevision: 0, workspaceId: randomUUID(), revision: 1 }
    const blocks = await assistant.turn({ ...input, editor }, { ...options, onProposal: () => assert.fail("unexpected proposal") })
    assert.ok(blocks[0]?.kind === "question" && blocks[0].text.includes("同一行") && !blocks[0].text.includes("field_"))
    assistantResponseSchema.parse({ requestId: input.requestId, traceId: randomUUID(), blocks })
})

test("a complete replacement in the same scope uses current fields without asking for a new input list", async (t) => {
    enableTransformProposals(t)
    const document = structuredClone(current)
    const component = document.components[0]!
    assert.ok(component.type === "table")
    const spec = { version: 1, kind: "browser-js", scope: "row", output: "text", target: "email" } as const
    const q = document.queries[0]!
    component.transforms = [{ ...spec, id: randomUUID(), digest: "b".repeat(43),
        bindingFingerprint: transformFingerprint(component, q, spec, "sqlite", resolveQueryTable(q, tables, "sqlite")) }]
    const editor = { kind: "saved" as const, document, localRevision: 0, workspaceId: randomUUID(), revision: 1 }
    for (const siblings of [["name"], ["visible", "name"], ["name", "visible"]]) {
        q.fields = [...siblings, "email", "hidden"]
        q.sql = "SELECT " + q.fields.join(", ") + " FROM accounts WHERE name = :name"
        component.transforms[0]!.bindingFingerprint = transformFingerprint(component, q, spec, "sqlite", resolveQueryTable(q, tables, "sqlite"))
        const assistant = new WorkspaceAssistant(sources, () => ({
            request: noTools,
            async planEdit(context) {
                const p = context as Planner
                if (p.purpose === "edit_plan") {
                    const target = p.transformTargets[0]!.fields.find((item) => item.name === "email")
                    assert.ok(target && "previous" in target)
                    assert.deepEqual(target.previous, { scope: "row", output: "text" })
                    return toolCall("plan_transform", { requirement: "拼接姓名和邮箱", targetRef: target.ref, output: "text", scope: "row", existingIntent: "full_replacement" })
                }
                assert.deepEqual((context as { inputs: { name: string }[] }).inputs.map(({ name }) => name), ["email", ...siblings])
                return toolCall("write_transform", { source })
            },
        }), { transformTickets: new TransformTickets() })
        let proposal: TransformProposal | undefined
        await assistant.turn({ ...input, editor, instruction: "将脚本完整替换为姓名和邮箱的拼接" },
            { ...options, onProposal: (result) => { proposal = result } })
        assert.deepEqual(proposal?.candidate.spec, { ...spec, fields: ["email", ...siblings] })
        editor.revision++
    }
})

for (const repaired of [false, true]) test("only the latest confirmed matching script can supply a follow-up intent, repaired=" + repaired, async t => {
    enableTransformProposals(t)
    const tickets = new TransformTickets()
    const dialogues = new DialogueReferences()
    t.after(() => tickets.dispose())
    const editor = { kind: "saved" as const, document: structuredClone(current), localRevision: 0, workspaceId: randomUUID(), revision: 1 }
    const conversationId = randomUUID()
    const first = "只显示前两位并追加标记"
    const next = "只显示前两位，去掉标记"
    let phase: "initial" | "follow" | "stale" | "cancelled" = "initial"
    let persisted = editor.document
    let reference: string | undefined
    let proposal: TransformProposal | undefined
    let writes = 0
    const assistant = new WorkspaceAssistant(sources, () => ({
        request: noTools,
        async planEdit(raw) {
            const context = raw as Planner & { instruction?: string; diagnostic?: string }
            assert.doesNotMatch(JSON.stringify(raw), /private-first-candidate|private-replacement|bindingFingerprint|"digest"/)
            if (context.purpose !== "edit_plan") {
                writes++
                assert.doesNotMatch(JSON.stringify(raw), /private-filter|private-key/)
                assert.equal(context.instruction, phase === "initial" ? first : next)
                return toolCall("write_transform", { source: context.diagnostic || repaired && phase === "follow" ? second : source })
            }
            const email = context.transformTargets[0]!.fields.find(item => item.name === "email") as { previous?: { requirement?: string } }
            assert.equal(email.previous?.requirement, phase === "follow" || phase === "cancelled" ? first : undefined)
            if (phase === "stale" || phase === "cancelled") return { kind: "finish", blocks: [{ kind: "text", text: "核对已结束" }] }
            return toolCall("plan_transform", { targetRef: ref(context, "email"), output: "text", scope: "value",
                requirement: phase === "initial" ? first : next })
        },
    }), { transformTickets: tickets, dialogues, assertSavedEditor: () => persisted })
    await assistant.turn({ ...input, editor, conversationId, instruction: "private-instruction" }, {
        ...options, onDialogue(ref) { reference = ref }, onProposal(value) { proposal = value },
    })
    assert.ok(reference && proposal)
    if (repaired) proposal = await tickets.repair({ ref: proposal.ref, code: "syntax_invalid" }, actor, new AbortController().signal)
    const preview = (p: TransformProposal) => tickets.startTrial({
        ...p.candidate, read: "a".repeat(43), confirmed: true, proposalRef: p.ref,
    }, actor, { documentKey: transformKey(editor.document),
        scope: { kind: "saved", baseline: { id: editor.workspaceId, revision: editor.revision } } })
    const trial = preview(proposal)
    const { spec, source: approved } = proposal.candidate
    const digest = transformDigest(spec, approved)
    const sealed = JSON.stringify(dialogues.read(options.session, reference).dialogue)
    assert.doesNotMatch(sealed, /private-|只显示前两位/)
    assert.ok(!sealed.includes(digest))
    const component = editor.document.components[0]!
    assert.ok(component.type === "table")
    const query = editor.document.queries[0]!
    const binding = { ...spec, id: randomUUID(), digest,
        bindingFingerprint: transformFingerprint(component, query, spec, "sqlite", resolveQueryTable(query, tables, "sqlite")) }
    component.transforms = [binding]
    editor.revision++
    const follow = (declined = false) => assistant.turn({ ...input, instruction: "改一下，不要显示标记", requestId: randomUUID(),
        conversationId, dialogueRef: reference, editor, ...(declined && { events: ["declined" as const] }) }, {
        ...options,
        onProposal(p) { assert.equal(phase, "follow"); proposal = p },
        onDialogue(ref) { if (phase === "follow") reference = ref },
    })
    phase = "stale"
    // Even an identical stable document cannot prove the reviewed proposal was saved.
    await follow()
    trial.onCommitted()
    persisted = current
    await follow()
    persisted = editor.document
    binding.digest = transformDigest(spec, repaired ? source : second)
    await follow()
    binding.digest = digest
    phase = "follow"
    const prior = reference
    await follow()
    assert.ok(reference && reference !== prior)
    assert.equal(transformDigest(proposal.candidate.spec, proposal.candidate.source), digest)
    // A second intent produces identical code. Cancelling it with or without
    // preview cannot overwrite the first intent, even when the digest matches.
    if (repaired) preview(proposal)
    tickets.cancel(proposal.ref, actor)
    phase = "cancelled"
    await follow()
    await follow(true)
    assert.equal(writes, repaired ? 3 : 2)
})

test("a replacement proposal follows structured intent and never changes the approved row scope", async (t) => {
    enableTransformProposals(t)
    const document = structuredClone(current)
    const component = document.components[0]!
    assert.ok(component.type === "table")
    const spec = { version: 1, kind: "browser-js", scope: "row", output: "text", target: "email" } as const
    const query = document.queries[0]!
    const binding = { ...spec, id: randomUUID(), digest: "b".repeat(43),
        bindingFingerprint: transformFingerprint(component, query, spec, "sqlite", resolveQueryTable(query, tables, "sqlite")) }
    component.transforms = [binding]
    const editor = { kind: "saved" as const, document, localRevision: 0, workspaceId: randomUUID(), revision: 1 }
    for (const existingIntent of [undefined, "preserve_unknown", "full_replacement"]) {
        let generated = 0
        let offered = 0
        const assistant = new WorkspaceAssistant(sources, () => ({
            request: noTools,
            async planEdit(context) {
                const p = context as Planner
                if (p.purpose === "edit_plan") {
                    assert.ok(!JSON.stringify(p).includes(binding.digest))
                    return toolCall("plan_transform", { requirement: "只显示邮箱前两位", targetRef: ref(p, "email"), output: "text", scope: "value",
                        existingIntent })
                }
                generated++
                return toolCall("write_transform", { source })
            },
        }), { transformTickets: new TransformTickets() })
        const blocks = await assistant.turn({ ...input, editor, instruction: "只显示邮箱前两位" },
            { ...options, onProposal: () => { offered++ } })
        assert.equal(blocks[0]?.kind, "text")
        assert.equal(generated, 1)
        assert.equal(offered, 1)
        assert.deepEqual(component.transforms, [binding])
    }
})

test("repair shares the original byte budget and rechecks source, workspace and model identity before sending", async (t) => {
    enableTransformProposals(t)
    for (const reason of ["bytes", "source", "model", "revision", "schema"]) {
        let attempts = 0
        let valid = true
        const tickets = new TransformTickets()
        const model: WorkspaceModel = {
            request: noTools,
            async planEdit(context, { beforeSend }) {
                beforeSend(400_000)
                attempts++
                const p = context as Planner
                if (p.purpose === "edit_plan") return toolCall("plan_transform", { requirement: "显示邮箱前两位", targetRef: ref(p, "email"), output: "text", scope: "value" })
                return toolCall("write_transform", { source })
            },
        }
        const assistant = new WorkspaceAssistant({
            ...sources, isScopeCurrent: () => reason !== "source" || valid,
            async describe() {
                const schema = await sources.describe()
                if (reason === "schema" && !valid) schema.tables = [{ name: "accounts", columns: columns.slice(1) }]
                return schema
            },
        }, () => {
            if (reason === "model" && !valid) throw Error("Model revoked")
            return model
        }, {
            transformTickets: tickets,
            assertTransformRevision(revision) {
                assert.equal(revision?.revision, 3)
                if (reason === "revision" && !valid) throw Error("Stale revision")
            },
        })
        let refId = ""
        await assistant.turn({ ...input, editor: {
            kind: "saved", document: current, localRevision: 0, revision: 3, workspaceId: randomUUID(),
        } }, { ...options, onProposal: (value) => { refId = value.ref } })
        valid = false
        await assert.rejects(tickets.repair({ ref: refId, code: "contract_invalid" }, actor, new AbortController().signal))
        assert.equal(attempts, 2)
    }
})

test("disabling the AI switch after planning prevents the source request", async (t) => {
    enableTransformProposals(t)
    let calls = 0
    const assistant = new WorkspaceAssistant(sources, () => ({
        request: noTools,
        async planEdit(context) {
            calls++
            delete process.env.SHURIVA_BROWSER_TRANSFORMS_AI
            return toolCall("plan_transform", { requirement: "显示邮箱前两位", targetRef: ref(context as Planner, "email"), output: "text", scope: "value" })
        },
    }), { transformTickets: new TransformTickets() })
    await assert.rejects(assistant.turn(input, { ...options, onProposal: () => assert.fail("unexpected candidate") }))
    assert.equal(calls, 1)
})

test("D11/15/16: script questions retain a validated hint for one reply, never a script, grant or stale selection", async t => {
    enableTransformProposals(t)
    const tickets = new TransformTickets()
    t.after(() => tickets.dispose())
    const dialogues = new DialogueReferences()
    const editor = { kind: "saved" as const, localRevision: 0, workspaceId: randomUUID(), revision: 1, document: current }
    const initial = { ...input, editor, conversationId: randomUUID(), instruction: "private-instruction" }
    const hint = { goal: "edit", kind: "transform", target: { componentId: table.id, field: "name" }, missing: "missing_rule" }
    let previous = ""
    let dialogueRef: string | undefined
    let proposed: TransformProposal | undefined
    let step: "initial" | "continue" | "switch" | "ordinary" | "stale" = "initial"
    const assistant = new WorkspaceAssistant(sources, () => ({
        request: noTools,
        async planEdit(context) {
            const prompt = context as Planner & { pendingTask?: typeof hint; validation?: unknown[] }
            if (step !== "initial") {
                assert.doesNotMatch(JSON.stringify(context), /private-instruction|private-question|private-key|private-label|private-first-candidate/)
                assert.ok(!JSON.stringify(context).includes(previous))
            }
            if (prompt.purpose !== "edit_plan") return toolCall("write_transform", step === "initial" ? { blocked: "missing_rule" } : { source })
            if (step === "initial" && prompt.validation) return { kind: "finish", blocks: [{ kind: "question", text: "private-question" }] }
            if (step === "initial") previous = ref(prompt, "name")
            else if (step === "continue" || step === "switch") assert.deepEqual(prompt.pendingTask, hint)
            else assert.equal(prompt.pendingTask, undefined)
            if (step !== "initial" && step !== "continue") return { kind: "finish", blocks: [{ kind: "text", text: "只答疑" }] }
            return toolCall("plan_transform", { requirement: "整理姓名", targetRef: ref(prompt, prompt.pendingTask?.target.field ?? "name"),
                scope: "value", output: "text" })
        },
    }), { transformTickets: tickets, dialogues })
    const run = (instruction: string, reference?: string, revision = 1) => assistant.turn({
        ...initial, requestId: randomUUID(), instruction, dialogueRef: reference, editor: { ...editor, revision },
    }, { ...options, onProposal(value) { proposed = value }, onDialogue(value) { dialogueRef = value } })
    const [question] = await run(initial.instruction)
    assert.ok(question?.kind === "question" && question.privateContext && dialogueRef && previous)
    const pending = dialogueRef
    const sealed = dialogues.read(options.session, pending).dialogue
    assert.doesNotMatch(JSON.stringify(sealed), /private-instruction|private-question|private-key|private-label|private-filter/)
    assert.ok(!JSON.stringify(sealed).includes(previous))
    step = "stale"
    await run("继续", pending, 2)
    step = "switch"
    await run("取消这项，改为答疑", pending)
    step = "ordinary"
    await run("再说明一下", dialogueRef)
    assert.equal(proposed, undefined)
    step = "continue"
    await run("使用默认的", pending)
    assert.partialDeepStrictEqual(proposed, { candidate: { componentId: table.id, spec: { target: "name" } } })
    assert.equal(dialogues.read(options.session, dialogueRef!).dialogue?.pending, undefined)
})

test("D17/18: numeric arguments remain free while private parameters are filtered", async t => {
    enableTransformProposals(t)
    const document = workspaceDocumentSchema.parse({ ...current, components: [table, {
        ...table, id: "sibling", columns: [{ field: "visible", group: "private-code" }],
    }] })
    const tickets = new TransformTickets()
    t.after(() => tickets.dispose())
    for (const [instruction, requirement, allow] of [
        ["显示姓名，截取前 2 位", "截取前2位", true],
        ["Please take 2 characters", "take 2 characters", true],
        ["截取前 2 位", "2", true],
        ["按 private-code 截取前 2 位", "按 private-code 截取前 2 位", false],
        ["按 private-filter 截取前 2 位", "按 private-filter 截取前 2 位", false],
    ] as const) {
        let sent = 0
        const assistant = new WorkspaceAssistant(sources, () => ({
            request: explainScriptFailure,
            async planEdit(context) {
                const plan = context as Planner
                if (plan.purpose === "edit_plan") return toolCall("plan_transform", {
                    requirement, targetRef: ref(plan, "name"), scope: "value", output: "text",
                })
                sent++
                assert.partialDeepStrictEqual(context, { instruction: requirement })
                assert.doesNotMatch(JSON.stringify(context), /private-code|private-filter|private-label|sibling/)
                return toolCall("write_transform", { source })
            },
        }), { transformTickets: tickets })
        const [reply] = await assistant.turn(assistantInput({ current: document, datasourceIds: [datasourceId], instruction }),
            { ...options, onProposal() { assert.ok(allow) } })
        assert.equal(sent, Number(allow))
        assert.equal(reply?.kind, "text")
        if (!allow) assert.ok(reply.modelText && reply.blocked)
        assert.ok(reply.privateContext)
    }
})

test("a controlled script blocker can reopen planning, but never releases a private observation or transcript", () => {
    const script = { tool: "plan_transform", args: {} }
    const inspection = { tool: "inspect_field", args: {} }
    for (const calls of [[script], [script, inspection], [inspection, script]]) {
        const turn = { transformPlan: { pending: () => ({ missing: "missing_rule" }) } } as unknown as Turn
        protectSubmission(turn, { calls })
        assert.equal(turn.privateContext, true)
        assert.equal(privateDecision(turn), calls.includes(inspection))
    }
})

test("blocked isolated script permits grouped edits and whole-task review only with all public obligations", async t => {
    enableTransformProposals(t)
    const tickets = new TransformTickets()
    t.after(() => tickets.dispose())
    for (const privateRequirement of [false, true]) {
        const requirements = [{ id: "a", requirement: "调整名称列宽" },
            { id: "b", requirement: privateRequirement ? "private-filter" : "改标题" }]
        const delivery = { goal: "edit", review: true, allOrNothing: true, requirements }
        let attempts = 0
        let reviewed = 0
        const request = async (input: unknown) => {
            const prompt = input as { purpose?: string; checkpoint?: { ref: string }; expected?: { taskId: string; possibleRefs: string[] }[] }
            if (prompt.purpose === "write_transform") return toolCall("write_transform", { blocked: "unsupported" })
            if (prompt.purpose === "explain_failure") {
                assert.ok("privateReviewBlocked" in prompt && prompt.privateReviewBlocked)
                assert.doesNotMatch(JSON.stringify(prompt), /private-|instruction|SELECT/)
                return { kind: "finish", blocks: [{ kind: "explanation", text: "未能完成复核。" }] }
            }
            if (prompt.purpose === "review_delivery") {
                reviewed++
                assert.doesNotMatch(JSON.stringify(prompt), /instruction|private-|proposed|previousRequirements|SELECT|taskProgress/)
                assert.deepEqual(prompt.expected?.map(item => item.taskId), ["a", "b"])
                return toolCall("review_delivery", { decision: "deliver", items: prompt.expected!.map(item => ({
                    taskId: item.taskId, status: "completed", refs: item.possibleRefs,
                })) })
            }
            if (++attempts === 1) return toolCall("plan_transform", { targetRef: ref(input as Planner, "name"),
                requirement: "调整显示", scope: "value", output: "text", delivery })
            assert.ok(attempts <= 3)
            const first = !prompt.checkpoint
            const operation = first ? { type: "column.width", componentId: table.id, field: "name", width: 115 }
                : { type: "component.rename", componentId: table.id, title: "更新标题" }
            const target = first ? { taskId: "a", kind: "column", field: "name" } : { taskId: "b", kind: "component" }
            return toolCall("propose_workspace", { mode: "operations", candidate: { operations: [operation] },
                stage: first ? { groups: [["a"], ["b"]] } : { from: prompt.checkpoint?.ref },
                targets: [{ ...target, componentId: table.id, intent: "changed" }] })
        }
        const assistant = new WorkspaceAssistant(sources, () => ({ request, planEdit: request }), { transformTickets: tickets })
        const blocks = await assistant.turn({ ...input, instruction: "private-instruction 调整列宽和标题" },
            { ...options, onProposal: () => assert.fail("no script") })
        assert.equal(attempts, 3)
        assert.equal(reviewed, Number(!privateRequirement))
        const draft = blocks.find(b => b.kind === "draft")
        if (privateRequirement) assert.equal(draft, undefined)
        else {
            const component = draft?.document.components[0]
            assert.ok(component?.type === "table")
            assert.equal(component.title, "更新标题")
            assert.equal(component.columns?.find(c => c.field === "name")?.width, 115)
        }
    }
})
