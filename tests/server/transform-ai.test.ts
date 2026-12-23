import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test, { type TestContext } from "node:test"
import { ConfiguredWorkspaceModel } from "../../server/ai/provider.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { TransformTickets } from "../../server/ai/transform-tickets.js"
import type { WorkspaceModel } from "../../server/ai/workspace-model.js"
import { resolveQueryTable } from "../../server/datasources/query-binding.js"
import { transformFingerprint } from "../../server/workspaces/transform-policy.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { assistantResponseSchema } from "../../shared/schemas/assistant-turn.js"
import type { TransformProposal } from "../../shared/schemas/transform-access.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput, toolCall, turnOptions } from "../fixtures/assistant-input.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"

const datasourceId = randomUUID()
const columns = ["name", "email", "visible", "hidden"].map((name) => ({ name, type: "TEXT" }))
const tables = [{ name: "accounts", columns }]
const sources = {
    getPublic: (id: string) => ({ id, name: id, engine: "sqlite" as const }),
    describe: async () => ({ tables, warnings: [], preferences: emptyDatasourcePreferences() }),
    isScopeCurrent: () => true,
}
const instruction = "用显示脚本把账户清单的邮箱前两位和姓名拼起来"
const query = { id: "q", datasourceId, table: "accounts", fields: columns.map((item) => item.name),
    filters: [{ field: "name", operator: "eq", value: "private-filter" }] }
const table = {
    type: "table", id: "accounts-table", title: "账户清单", queryId: "q", columns: [
        { field: "email", label: "邮箱", dictionary: [{ value: "private-key", label: "private-label" }] },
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

function enable(t: TestContext) {
    for (const key of ["SHURIVA_BROWSER_TRANSFORMS", "SHURIVA_BROWSER_TRANSFORMS_AI"]) {
        const previous = process.env[key]
        process.env[key] = "1"
        t.after(() => {
            if (previous === undefined) delete process.env[key]
            else process.env[key] = previous
        })
    }
}

const noTools = async () => { throw new Error("An isolated editor proposal must not enter the ordinary workspace tool loop") }

test("DeepSeek plans with scoped handles and writes using output names, repair never receives the previous candidate", async (t) => {
    enable(t)
    const tickets = new TransformTickets()
    const period = { field: "posted", range: { type: "fixed", from: "1997-11-15", to: "1997-11-16" } }
    const dated = workspaceDocumentSchema.parse({ ...current, components: [{ ...table, title: "Ledger 1997-11-15", period,
        columns: [...table.columns, { field: "name", label: "Name 1997-11-16" }] }, detail] })
    const input = assistantInput({ current: dated, datasourceIds: [datasourceId], instruction })
    const bodies: string[] = []
    const plans: Planner[] = []
    t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, init: RequestInit) => {
        const raw = String(init.body)
        bodies.push(raw)
        const body = JSON.parse(raw)
        const tools = body.tools.map((item: { function: { name: string } }) => item.function.name)
        const prompt = JSON.parse(body.messages.at(-1).content)
        if (prompt.purpose === "edit_plan") {
            plans.push(prompt)
            assert.deepEqual(tools.sort(), ["plan_transform", "plan_workspace"])
            assert.deepEqual(prompt.transformTargets[0].fields.map((f: { name: string }) => f.name), ["name", "email", "visible"])
            return Response.json(chatToolReply({
                targetRef: ref(prompt, "email"), scope: "row", output: "text",
            }, "plan_transform"))
        }
        assert.equal(prompt.purpose, "write_transform")
        assert.deepEqual(tools, ["write_transform"])
        assert.deepEqual(prompt.inputs, [
            { name: "email", type: "text", label: "邮箱" }, { name: "name", type: "text", label: "指定时段" }, { name: "visible", type: "text" },
        ])
        const guidance = body.tools[0].function.description
        assert.match(guidance, /按 name/)
        assert.match(guidance, /map 回调的第二个参数/)
        assert.doesNotMatch(guidance, /\bv[12]\b|row\.index/)
        assert.ok(!body.messages[0].content.includes(guidance))
        assert.equal(prompt.instruction, instruction)
        assert.doesNotMatch(raw, /private-first-candidate|private-replacement|accounts-table|private-filter|private-label|private-key/)
        return Response.json(chatToolReply({ source: prompt.diagnostic ? second : source }, "write_transform"))
    })
    const datedSources = { ...sources, describe: async () => ({ ...await sources.describe(),
        tables: [{ name: "accounts", columns: [...columns, { name: "posted", type: "DATE" }] }] }) }
    const assistant = new WorkspaceAssistant(datedSources, () => new ConfiguredWorkspaceModel({
        provider: "deepseek", apiKey: "local-only", model: "deepseek-chat", baseUrl: "https://local.invalid",
    }), { transformTickets: tickets })
    let proposal: TransformProposal | undefined
    const blocks = await assistant.turn(input, { ...options, onProposal: (value) => { proposal = value } })
    assert.ok(proposal)
    assert.equal(proposal.candidate.source, source)
    assert.equal(proposal.candidate.componentId, table.id)
    assert.deepEqual(proposal.candidate.spec, { version: 1, kind: "browser-js", target: "email", scope: "row", output: "text" })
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
    assert.equal(repaired.candidate.source, second)
    assert.deepEqual(repaired.candidate.spec, proposal.candidate.spec)
    assert.equal(repaired.candidate.componentId, proposal.candidate.componentId)
    assert.equal(bodies.length, 3)
    assert.ok(bodies.every((body) => !/private-filter|private-label|private-key|local-only|1997-11-1[56]/.test(body)))
    assert.match(bodies[2]!, /syntax_invalid/)
    await assert.rejects(tickets.repair(request, actor, new AbortController().signal))
    await assert.rejects(tickets.repair({ ...request, ref: repaired.ref }, actor, new AbortController().signal))
    assert.equal(bodies.length, 3)
    await assistant.turn(input, { ...options, onProposal: () => {} })
    assert.notEqual(ref(plans[0]!, "email"), ref(plans[1]!, "email"))
})

test("without negotiation, candidate receiver, both switches or an authorized target, never advertise the script tool", async (t) => {
    enable(t)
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

test("native private tools reject invalid arguments inside their private context", async t => {
    enable(t)
    const calls = new Map<string, number>()
    t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, init: RequestInit) => {
        const body = String(init.body)
        assert.doesNotMatch(body, /private-unused-value/)
        const name = body.includes('"name":"plan_transform"') ? "plan_transform" : "propose_business_rule"
        calls.set(name, (calls.get(name) ?? 0) + 1)
        return Response.json(chatToolReply({ source: "private-unused-value" }, name))
    })
    const assistant = new WorkspaceAssistant(sources, () => new ConfiguredWorkspaceModel({
        provider: "deepseek", apiKey: "local-only", model: "deepseek-chat", baseUrl: "https://local.invalid",
    }), { transformTickets: new TransformTickets() })
    const creation = assistantInput({ instruction: "给字段增加业务说明", datasourceIds: [datasourceId] })
    for (const task of [input, creation]) {
        const [question] = await assistant.turn(task, { ...options, onProposal: () => assert.fail("unexpected proposal") })
        assert.ok(question?.kind === "question" && question.privateContext && question.choicesRef,
            JSON.stringify({ surface: task.surface, kind: question?.kind, text: question?.kind === "question" ? question.text : undefined }))
        assert.doesNotMatch(question.text, /private-unused-value/)
    }
    assert.ok((calls.get("plan_transform") ?? 0) >= 2)
    assert.ok((calls.get("propose_business_rule") ?? 0) >= 1)
})

test("native script planning and generation use precise private feedback without replaying rejected code", async t => {
    enable(t)
    const requests: string[] = []
    t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, init: RequestInit) => {
        const raw = String(init.body)
        assert.doesNotMatch(raw, /private-|bad-ref_/)
        const body = JSON.parse(raw)
        const prompt = JSON.parse(body.messages.at(-1).content)
        requests.push(prompt.purpose)
        if (prompt.purpose === "edit_plan") {
            if (requests.length === 1) return Response.json(chatToolReply({ targetRef: "bad-ref_", scope: "row", output: "text" }, "plan_transform"))
            assert.deepEqual(prompt.validation[0].path, ["targetRef"])
            return Response.json(chatToolReply({ targetRef: ref(prompt, "email"), scope: "row", output: "text" }, "plan_transform"))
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

test("a script correction cannot switch away from the first valid target", async t => {
    enable(t)
    let calls = 0
    const assistant = new WorkspaceAssistant(sources, () => ({
        request: noTools,
        async planEdit(context) {
            const prompt = context as Planner
            assert.equal(prompt.purpose, "edit_plan")
            calls++
            return toolCall("plan_transform", { targetRef: ref(prompt, calls === 1 ? "email" : "name"),
                scope: "row", output: calls === 1 ? "number" : "text" })
        },
    }), { transformTickets: new TransformTickets() })
    const [question] = await assistant.turn(input, { ...options, onProposal: () => assert.fail("unexpected candidate") })
    assert.ok(question?.kind === "question" && question.privateContext)
    assert.equal(calls, 2)
})

test("invalid targets or model-supplied input lists fail before writing any source", async (t) => {
    enable(t)
    const attempts = [
        () => ({ targetRef: "bad-ref_" }),
        (p: Planner) => ({ extraRefs: [ref(p, "name", 1)] }),
        (p: Planner) => ({ extraRefs: [ref(p, "name")] }),
        () => ({ inputs: ["email", "hidden"] }),
        () => ({ output: "number" }),
        () => ({ source }),
    ]
    for (const unsafe of attempts) {
        let calls = 0
        const assistant = new WorkspaceAssistant(sources, () => ({
            request: noTools,
            async planEdit(context) {
                calls++
                const p = context as Planner
                assert.equal(p.purpose, "edit_plan")
                if (calls > 1) assert.ok("validation" in p)
                return toolCall("plan_transform", { targetRef: ref(p, "email"), scope: "row", output: "text", ...unsafe(p) })
            },
        }), { transformTickets: new TransformTickets() })
        const [question] = await assistant.turn(input, { ...options, onProposal: () => assert.fail("unexpected candidate") })
        assert.ok(question?.kind === "question" && question.privateContext && question.choicesRef)
        assert.equal(calls, 2)
    }
})

test("existing script IDs, digests and protected rules are not sent, and ambiguity cannot generate a draft", async (t) => {
    enable(t)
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
            for (const secret of [binding.id, binding.digest, binding.bindingFingerprint, "private-filter", "private-key", "private-label"]) {
                assert.ok(!JSON.stringify(context).includes(secret))
            }
            if (p.purpose === "edit_plan") return toolCall("plan_transform", { targetRef: ref(p, "email"), output: "text", scope: "value" })
            return toolCall("write_transform", { question: "请说明需要保留的旧逻辑。" })
        },
    }), { transformTickets: new TransformTickets() })
    const blocks = await assistant.turn({ ...input, editor: {
        kind: "saved", document: bound, localRevision: 0, workspaceId: randomUUID(), revision: 1,
    } }, { ...options, onProposal: () => assert.fail("ambiguous candidate") })
    assert.ok(blocks.length === 1 && blocks[0]?.kind === "question" && blocks[0].privateContext)
})

test("automatic table inputs exclude hidden, non-scalar, scripted and rule-bound siblings", async (t) => {
    enable(t)
    const records = [{ name: "accounts", columns: [...columns, { name: "file", type: "BLOB" }] }]
    const plan = { version: 1, rules: [{ id: randomUUID(), when: { op: "text.startsWith", input: { op: "cell" }, expected: "x" },
        then: { op: "literal", value: "-" } }] }
    const document = workspaceDocumentSchema.parse({
        version: 2, title: "账户", queries: [{ ...query, fields: [...query.fields, "file"] }],
        components: [{ ...table, columns: [...table.columns, { field: "visible", displayPlan: plan }] }],
    })
    const component = document.components[0]!
    assert.ok(component.type === "table")
    const spec = { version: 1, kind: "browser-js", scope: "row", target: "email", output: "text" } as const
    const q = document.queries[0]!
    component.transforms = [{ ...spec, id: randomUUID(), digest: "b".repeat(43),
        bindingFingerprint: transformFingerprint(component, q, spec, "sqlite", resolveQueryTable(q, records, "sqlite")) }]
    const assistant = new WorkspaceAssistant({ ...sources, describe: async () => ({
        tables: records, warnings: [], preferences: emptyDatasourcePreferences(),
    }) }, () => ({
        request: noTools,
        async planEdit(context) {
            const p = context as Planner
            if (p.purpose === "edit_plan") return toolCall("plan_transform", { targetRef: ref(p, "name"), scope: "row", output: "text" })
            assert.deepEqual((context as { inputs: { name: string }[] }).inputs.map(({ name }) => name), ["name"])
            return toolCall("write_transform", { source })
        },
    }), { transformTickets: new TransformTickets() })
    let proposal: TransformProposal | undefined
    await assistant.turn({ ...input, editor: {
        kind: "saved", document, localRevision: 0, workspaceId: randomUUID(), revision: 1,
    } }, { ...options, onProposal: (result) => { proposal = result } })
    assert.deepEqual(proposal?.candidate.spec, { version: 1, kind: "browser-js", target: "name", scope: "row", output: "text" })
})

test("metric row proposals automatically read other authorized outputs, value sees only its own field", async (t) => {
    enable(t)
    const document = workspaceDocumentSchema.parse({
        version: 2, title: "账户", queries: [{ id: "q", datasourceId, table: "accounts", fields: ["total", "withEmail"],
            aggregates: [{ fn: "count", field: "name", as: "total" }, { fn: "count", field: "email", as: "withEmail" }] }],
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
                    return toolCall("plan_transform", { targetRef: ref(p, "withEmail"), scope, output: "text" })
                }
                assert.deepEqual((context as { inputs: { name: string }[] }).inputs.map(({ name }) => name), expected)
                return toolCall("write_transform", { source })
            },
        }), { transformTickets: new TransformTickets() })
        let proposal: TransformProposal | undefined
        await assistant.turn(task, { ...options, onProposal: (result) => { proposal = result } })
        assert.deepEqual(proposal?.candidate.spec, { version: 1, kind: "browser-js", target: "withEmail", scope, output: "text" })
    }
})

test("scatter X is input-only and a monthly chart never offers a script that cannot be saved", async (t) => {
    enable(t)
    const chart = { type: "chart", id: "points", title: "分布", queryId: "q", chartType: "scatter", xField: "x", yField: "y" }
    const document = workspaceDocumentSchema.parse({
        version: 2, title: "图表", components: [chart, { ...chart, id: "month", queryId: "trend", title: "月趋势",
            chartType: "line", xField: "period", yField: "total", time: { unit: "month" } }],
        queries: [
            { id: "q", datasourceId, table: "records", fields: ["x", "y"] },
            { id: "trend", datasourceId, table: "records", fields: ["period", "total"], groupBy: ["period"],
                timeBucket: { field: "created", unit: "day", as: "period" }, aggregates: [{ fn: "count", field: "y", as: "total" }] },
        ],
    })
    const records = { name: "records", columns: [
        { name: "x", type: "INTEGER" }, { name: "y", type: "INTEGER" }, { name: "created", type: "DATETIME" },
    ] }
    const assistant = new WorkspaceAssistant({ ...sources, describe: async () => ({
        tables: [records], warnings: [], preferences: emptyDatasourcePreferences(),
    }) }, () => ({
        request: noTools,
        async planEdit(context) {
            const p = context as Planner
            assert.equal(p.purpose, "edit_plan")
            assert.deepEqual(p.transformTargets.map((target) => target.title), ["分布"])
            assert.deepEqual(p.transformTargets[0]!.fields.map((field) => [field.name, "inputOnly" in field && field.inputOnly]),
                [["x", true], ["y", false]])
            return toolCall("plan_workspace", { actions: [{ kind: "unsupported", reason: "横轴只能作为输入。" }] })
        },
    }), { transformTickets: new TransformTickets() })
    const task = assistantInput({ current: document, instruction: "调整散点图横轴的显示脚本", datasourceIds: [datasourceId] })
    const blocks = await assistant.turn(task, { ...options, onProposal: () => assert.fail("unexpected candidate") })
    assert.equal(blocks[0]?.kind, "text")
})

test("script planning excludes private point views and keeps independent targets", async t => {
    enable(t)
    const document = workspaceDocumentSchema.parse({
        version: 2, title: "账户", queries: [query, { ...query, id: "private", filters: [] }, {
            id: "groups", datasourceId, table: "accounts", fields: ["visible", "total"], groupBy: ["visible"],
            aggregates: [{ fn: "count", field: "name", as: "total" }],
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
        tables: [accounts], warnings: [], preferences: emptyDatasourcePreferences(),
    }) }, () => ({
        request: noTools,
        async planEdit(context) {
            const targets = (context as Planner).transformTargets
            assert.deepEqual(targets.map(target => target.title), [table.title, detail.title, "独立详情"])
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
    enable(t)
    const fields = ["signupCount", "x", "index", "注册 人数", ...Array.from({ length: 96 }, (_, i) => "metric" + i)]
    const records = { name: "records", columns: [...fields, "unselected"].map((name) => ({
        name, type: name === "注册 人数" ? "TEXT" : "INTEGER",
    })) }
    const document = workspaceDocumentSchema.parse({
        version: 2, title: "图表", queries: [{ id: "q", datasourceId, table: records.name, fields }],
        components: [{ type: "chart", id: "points", title: "分布", queryId: "q", chartType: "scatter", xField: "x", yField: "signupCount" }],
    })
    const task = assistantInput({ current: document, instruction: "用显示脚本处理本页所有输出字段", datasourceIds: [datasourceId] })
    for (const target of ["注册 人数", "signupCount"]) {
        let calls = 0
        const assistant = new WorkspaceAssistant({ ...sources, describe: async () => ({
            tables: [records], warnings: [], preferences: emptyDatasourcePreferences(),
        }) }, () => ({
            request: noTools,
            async planEdit(context) {
                calls++
                const p = context as Planner
                if (p.purpose === "edit_plan") {
                    const available = p.transformTargets[0]!.fields
                    assert.deepEqual(available.map((field) => field.name), fields)
                    const extra = available.find((field) => field.name === "注册 人数")!
                    assert.deepEqual(JSON.parse(JSON.stringify(extra)), { name: "注册 人数", type: "text", ref: extra.ref, inputOnly: true })
                    return toolCall("plan_transform", { targetRef: ref(p, target), scope: "page", output: "number" })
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
            assert.equal(calls, 2)
            assert.deepEqual(proposal?.candidate.spec, { version: 1, kind: "browser-js", target, scope: "page", output: "number" })
        } else {
            const [question] = await response
            assert.ok(question?.kind === "question" && question.privateContext && question.choicesRef)
            assert.equal(calls, 2)
            assert.equal(proposal, undefined)
        }
    }
})

test("a display-only capability limit can be explained without querying or writing a script", async (t) => {
    enable(t)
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
    enable(t)
    const fields = ["email", ...Array.from({ length: 99 }, (_, i) => "field_" + i + "_".repeat(78))]
    const metadata = [{ name: query.table, columns: fields.map((name) => ({ name, type: "TEXT" })) }]
    const document = workspaceDocumentSchema.parse({
        version: 2, title: "宽表", queries: [{ ...query, filters: [], fields }], components: [{ ...table, columns: undefined }],
    })
    const component = document.components[0]!
    assert.ok(component.type === "table")
    const wide = document.queries[0]!
    const spec = { version: 1, kind: "browser-js", scope: "row", output: "text", target: "email" } as const
    component.transforms = [{ ...spec, id: randomUUID(), digest: "b".repeat(43),
        bindingFingerprint: transformFingerprint(component, wide, spec, "sqlite", resolveQueryTable(wide, metadata, "sqlite")) }]
    const assistant = new WorkspaceAssistant({
        ...sources, describe: async () => ({ tables: metadata, warnings: [], preferences: emptyDatasourcePreferences() }),
    }, () => ({
        request: noTools,
        async planEdit(context) {
            return toolCall("plan_transform", { targetRef: ref(context as Planner, "email"), output: "text",
                scope: "row", existingIntent: "preserve_unknown" })
        },
    }), { transformTickets: new TransformTickets() })
    const editor = { kind: "saved" as const, document, localRevision: 0, workspaceId: randomUUID(), revision: 1 }
    const blocks = await assistant.turn({ ...input, editor }, { ...options, onProposal: () => assert.fail("unexpected proposal") })
    assert.ok(blocks[0]?.kind === "question" && blocks[0].text.includes("同一行") && !blocks[0].text.includes("field_"))
    assistantResponseSchema.parse({ requestId: input.requestId, traceId: randomUUID(), blocks })
})

test("a complete replacement in the same scope uses current fields without asking for a new input list", async (t) => {
    enable(t)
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
        const assistant = new WorkspaceAssistant(sources, () => ({
            request: noTools,
            async planEdit(context) {
                const p = context as Planner
                if (p.purpose === "edit_plan") {
                    const target = p.transformTargets[0]!.fields.find((item) => item.name === "email")
                    assert.ok(target && "previous" in target)
                    assert.deepEqual(target.previous, { scope: "row", output: "text" })
                    return toolCall("plan_transform", { targetRef: target.ref, output: "text", scope: "row", existingIntent: "full_replacement" })
                }
                assert.deepEqual((context as { inputs: { name: string }[] }).inputs.map(({ name }) => name), ["email", ...siblings])
                return toolCall("write_transform", { source })
            },
        }), { transformTickets: new TransformTickets() })
        let proposal: TransformProposal | undefined
        await assistant.turn({ ...input, editor, instruction: "将脚本完整替换为姓名和邮箱的拼接" },
            { ...options, onProposal: (result) => { proposal = result } })
        assert.deepEqual(proposal?.candidate.spec, spec)
        editor.revision++
    }
})

test("a replacement proposal follows structured intent and never changes the approved row scope", async (t) => {
    enable(t)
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
                    return toolCall("plan_transform", { targetRef: ref(p, "email"), output: "text", scope: "value",
                        existingIntent })
                }
                generated++
                return toolCall("write_transform", { source })
            },
        }), { transformTickets: new TransformTickets() })
        const replace = existingIntent === "full_replacement"
        const blocks = await assistant.turn({ ...input, editor, instruction: "只显示邮箱前两位" },
            { ...options, onProposal: () => { offered++ } })
        assert.equal(blocks[0]?.kind, replace ? "text" : "question")
        assert.equal(generated, Number(replace))
        assert.equal(offered, Number(replace))
        assert.deepEqual(component.transforms, [binding])
    }
})

test("repair shares the original byte budget and rechecks source, workspace and model identity before sending", async (t) => {
    enable(t)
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
                if (p.purpose === "edit_plan") return toolCall("plan_transform", { targetRef: ref(p, "email"), output: "text", scope: "value" })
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
    enable(t)
    let calls = 0
    const assistant = new WorkspaceAssistant(sources, () => ({
        request: noTools,
        async planEdit(context) {
            calls++
            delete process.env.SHURIVA_BROWSER_TRANSFORMS_AI
            return toolCall("plan_transform", { targetRef: ref(context as Planner, "email"), output: "text", scope: "value" })
        },
    }), { transformTickets: new TransformTickets() })
    await assert.rejects(assistant.turn(input, { ...options, onProposal: () => assert.fail("unexpected candidate") }))
    assert.equal(calls, 1)
})
