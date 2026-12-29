import { validateWorkspaceBindings } from "../../server/workspaces/runtime-validation.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { inspectField } from "../../server/datasources/inspect-field.js"
import { transformKey } from "../../server/workspaces/transform-access.js"
import type { TransformProposal } from "../../shared/schemas/transform-access.js"
import { TransformTickets } from "../../server/ai/transform-tickets.js"
import { enableTransformProposals } from "../fixtures/transform-ai.js"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { FieldInspections } from "../../server/ai/field-inspections.js"
import { prepareSources, type GenerationSources } from "../../server/ai/generation-sources.js"
import { modelDecision } from "../../server/ai/model-decision.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import type { Feedback } from "../../server/ai/validation-feedback.js"
import type { AssistantActivity } from "../../shared/schemas/assistant-activity.js"
import type { TraceEvent } from "../../shared/schemas/assistant-trace.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assertDraft, assistantInput, fixturePrepareRead, fixtureSchema, toolCall, turnOptions } from "../fixtures/assistant-input.js"
import { nativeQuery } from "../fixtures/native-query.js"

const id = randomUUID()
const signal = new AbortController().signal
const binding = { id, engine: "sqlite" as const, table: "orders", field: "status", metadataRevision: 0 }
const current = workspaceDocumentSchema.parse({
    version: 2, title: "订单",
    queries: [nativeQuery(id, "SELECT id, status FROM orders ORDER BY id DESC", "orders", ["id", "status"])],
    components: [{ type: "table", id: "list", title: "订单列表", queryId: "q", columns: [{ field: "id", label: "编号" }] },
        { type: "table", id: "other", title: "原始列表", queryId: "q" }],
})

function fixture() {
    const schema = fixtureSchema({ warnings: [], tables: [{ name: "orders", kind: "table" as const, columns: [
        { name: "id", type: "INTEGER", primaryKeyPosition: 1 }, { name: "status", type: "TEXT" }, { name: "unused", type: "TEXT" },
    ] }] })
    const columns = schema.preferences.access.tables[0]!.columns
    for (const column of columns) if (column.name !== "id") Object.assign(column, { allowAiValues: true, permissionOrigin: "user" })
    let reads = 0
    let live = true
    const sources = {
        getPublic: () => ({ id, name: "orders", engine: "sqlite" as const }),
        isScopeCurrent: () => live, describe: async () => schema, prepareRead: fixturePrepareRead,
        execute: async query => {
            reads++
            assert.deepEqual(query.fields, ["status"])
            assert.equal(query.limit, 21)
            assert.match(query.sql!, /^SELECT DISTINCT .status. FROM .orders. WHERE .status. IS NOT NULL$/)
            return [{ status: "fulfilled" }, { status: "pending" }]
        },
    } satisfies GenerationSources
    return { sources, revoke() { live = false }, reads: () => reads }
}

type Prompt = {
    inspectionTargets: FieldInspections["directory"]
    results: { data: { targetRef: string; values: { ref: string; value: string }[] } }[]
}

test("public component probes inspect only the eligible read, keeping row and chart scopes private", async () => {
    const { sources } = fixture()
    const schema = await sources.describe()
    schema.preferences.tables = [{ name: "orders", description: "", columns: [{ name: "status", description: "",
        analysis: { sensitivity: "normal", businessRole: "分类", reason: "普通字段" } }] }]
    const period = { field: "created", range: { type: "fixed", from: "2026-01-01", to: "2026-01-07" } } as const
    schema.tables[0]!.columns.push({ name: "created", type: "DATE" })
    for (const component of [
        { type: "detail" }, { type: "metric", field: "status" },
        { type: "chart", chartType: "bar", xField: "status", yField: "id" },
    ]) {
        let reads = 0
        const scope = await prepareSources({ ...sources, canSampleInspection: target => target.field === "status",
            async execute(query, _, options) {
                reads++
                assert.equal(query.limit, component.type === "chart" ? 7 : 1)
                assert.equal(query.offset, 0)
                assert.equal(query.sql, current.queries[0]!.sql)
                assert.deepEqual(options?.period, period)
                return [{ status: "private-input" }]
            } }, new Set([id]), signal)
        const doc = workspaceDocumentSchema.parse({ ...current, queries: [{ ...current.queries[0], limit: 7 }],
            components: [{ id: "block", title: "展示", queryId: "q", ...component, period }] })
        const inspections = new FieldInspections(scope, doc)
        const field = inspections.directory.find(entry => entry.field === "status")!
        const targetRef = field.targetRef
        assert.ok(targetRef && field.scriptOnly && field.allowSample && !field.allowExtended)
        assert.equal((await inspections.inspect({ targetRef, mode: "distinct" }, signal)).ok, false)
        assert.equal(reads, 0)
        const result = await inspections.inspect({ targetRef, mode: "profile" }, signal)
        assert.partialDeepStrictEqual(result, { ok: true, data: { status: "success", complete: false } })
        assert.equal(reads, 1)
        assert.doesNotMatch(JSON.stringify([result, inspections.directory]), /private-input/)
        const item = doc.components[0]!
        const blocked = (change: object) => new FieldInspections(scope, { ...doc, components: [{ ...item, ...change }] })
            .directory.every(target => !target.canInspect)
        assert.ok(blocked({ pageFilters: [{ defaultValue: "private" }] }))
        if (component.type === "detail") assert.ok(blocked({ rowFrom: { componentId: "t", keyField: "id" } }))
        if (component.type === "chart") assert.ok(blocked({ time: { field: "created" } }))
        assert.ok(blocked({ type: "count" }))
    }
})

test("overflow can change the inspection purpose only with a distinct script grant, sharing the physical field budget", async () => {
    const { sources } = fixture()
    const schema = await sources.describe()
    schema.preferences.tables = [{ name: "orders", description: "", columns: [{ name: "status", description: "",
        analysis: { sensitivity: "normal", businessRole: "分类", reason: "普通字段" } }] }]
    for (const allowed of [false, true]) {
        let reads = 0
        const scope = await prepareSources({ ...sources, canSampleInspection: () => allowed,
            async execute(query) {
                reads++
                return Array.from({ length: query.limit }, (_, i) => ({ status: "example-" + i }))
            } }, new Set([id]), signal)
        const inspections = new FieldInspections(scope, current)
        const [one, two] = inspections.directory.filter(field => field.field === "status")
        const targetRef = one!.targetRef
        assert.equal(!!one!.allowSample, allowed)
        const overflow = await inspections.inspect({ targetRef, mode: "distinct" }, signal)
        assert.partialDeepStrictEqual(overflow, { ok: true, data: { status: "too_many_values", valuesReturned: false } })
        assert.equal(inspections.blocked(targetRef!, "sample"), false)
        const receipt = await inspections.inspect({ targetRef, mode: "sample" }, signal, async values => values.slice(0, 1))
        assert.partialDeepStrictEqual(receipt, { ok: true, data: {
            status: allowed ? "success" : "access_denied", complete: false, valuesReturned: false,
        } })
        assert.doesNotMatch(JSON.stringify([receipt, inspections.progress]), /example-/)
        assert.equal(inspections.active, false)
        if (allowed) {
            assert.deepEqual(inspections.progress?.inspectionBudget, { fieldsRemaining: 4, valuesRemaining: 80 })
            const next = await inspections.inspect({ targetRef: two!.targetRef, mode: "profile" }, signal)
            assert.partialDeepStrictEqual(next, { ok: true, data: { status: "previously_inspected" } })
            assert.ok(inspections.evidence("list", "status"))
            assert.equal(inspections.evidence("other", "status"), undefined)
        }
        assert.equal(reads, allowed ? 2 : 1)
    }
})

for (const mode of ["sample", "profile", "statistics", "revoked"] as const)
    test("script evidence is bound to an authorized filtered projection and never to ordinary history: " + mode, async t => {
        enableTransformProposals(t)
        const tickets = new TransformTickets()
        t.after(() => tickets.dispose())
        const { sources } = fixture()
        const schema = await sources.describe()
        schema.preferences.tables = [{ name: "orders", description: "", columns: [{ name: "status", description: "",
            analysis: { sensitivity: "normal", businessRole: "分类", reason: "普通字段" } }] }]
        const document = structuredClone(current)
        document.queries[0]!.sql = "SELECT id, status FROM orders WHERE id > 1"
        const secret = "private-value-278591"
        let grant = true
        let samples = 0
        let writes = 0
        const publicFacts: unknown[] = []
        const assistant = new WorkspaceAssistant({
            ...sources,
            canSampleInspection: target => grant && target.field === "status" && target.id === id,
            async execute(query) {
                assert.equal(query.sql, document.queries[0]!.sql)
                return [{ status: mode === "statistics" ? 278591 : secret }, { status: null }]
            },
        }, () => ({
            async request(context, options) {
                samples++
                assert.deepEqual(Object.keys(options.tools), ["select_sample_shapes"])
                assert.deepEqual((context as { samples: unknown[] }).samples, [{ index: 0, value: secret }])
                if (mode === "revoked") grant = false
                return toolCall("select_sample_shapes", { representatives: [0] })
            },
            async planEdit(context, options) {
                publicFacts.push(context)
                const prompt = context as Prompt & { purpose: string; inputs: { evidence: Record<string, { complete: boolean }> }[]
                    transformTargets: { fields: { name: string; ref: string }[] }[] }
                if (prompt.purpose === "write_transform") {
                    writes++
                    assert.equal(prompt.inputs[0]!.evidence[mode]?.complete, false)
                    if (mode === "sample") assert.match(JSON.stringify(context), /separator -/)
                    if (mode === "statistics") assert.match(JSON.stringify(context), /magnitude/)
                    return toolCall("write_transform", { source: "input => input == null ? null : String(input).toUpperCase()" })
                }
                if (!prompt.results.length) {
                    const target = prompt.inspectionTargets.find(entry => entry.field === "status")!
                    assert.equal(target.allowSample, true)
                    assert.equal(target.scriptOnly, true)
                    return toolCall("inspect_field", { targetRef: target.targetRef, mode: mode === "revoked" ? "sample" : mode })
                }
                assert.ok(options.tools.plan_transform)
                assert.equal(options.tools.apply_field_dictionary, undefined)
                assert.partialDeepStrictEqual(prompt.results[0]?.data, { status: "success", complete: false, mapped: false })
                return toolCall("plan_transform", { targetRef: prompt.transformTargets[0]!.fields.find(field => field.name === "status")!.ref,
                    scope: "value", output: "text", requirement: "显示大写文本" })
            },
        }), { transformTickets: tickets })
        let proposals = 0
        const run = assistant.turn(assistantInput({ instruction: "按实际结构显示大写文本", datasourceIds: [id],
            current: document, targetComponentId: "list" }), {
            ...turnOptions, transformProtocol: true, onProposal(candidate) { proposals++; publicFacts.push(candidate) },
            onTranscript(history) { publicFacts.push(history) }, record(event) { publicFacts.push(event) },
        })
        if (mode === "revoked") await assert.rejects(run, { reason: "ai_source_scope_changed" })
        else publicFacts.push(await run)
        assert.equal(proposals, mode === "revoked" ? 0 : 1, JSON.stringify(publicFacts.slice(-3)))
        assert.equal(writes, proposals)
        assert.equal(samples, mode === "sample" || mode === "revoked" ? 1 : 0)
        assert.doesNotMatch(JSON.stringify(publicFacts), /private-value|278591/)
    })

for (const denied of [false, true]) test("distinct mapping reaches only an explicitly bound script, mismatch=" + denied, async t => {
    enableTransformProposals(t)
    const tickets = new TransformTickets()
    t.after(() => tickets.dispose())
    const { sources, reads } = fixture()
    const events: unknown[] = []
    const proposals: TransformProposal[] = []
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context, options) {
            assert.deepEqual(Object.keys(options.tools), ["apply_field_dictionary"])
            const { targetRef, values } = (context as Prompt).results[0]!.data
            assert.deepEqual(values.map(v => v.value), ["fulfilled", "pending"])
            return toolCall("apply_field_dictionary", { targetRef, mappings: values.map(({ ref }, index) =>
                ({ ref, label: index ? "待处理" : "已办妥", color: index ? "orange" : "green" })) })
        },
        async planEdit(context, options) {
            events.push(context)
            assert.equal(options.tools.apply_field_dictionary, undefined)
            const prompt = context as Prompt & { purpose: string; validation?: unknown[]
                transformTargets: { fields: { name: string; ref: string }[] }[] }
            if (prompt.purpose === "write_transform") {
                assert.equal(denied, false)
                assert.partialDeepStrictEqual(context, { inputs: [{ name: "status", lookup: true, entryCount: 2 }] })
                return toolCall("write_transform", { source: "(input, lookup) => lookup(input)?.label ?? null" })
            }
            if (prompt.validation?.length) {
                assert.ok(denied)
                assert.partialDeepStrictEqual(prompt.validation[0], { path: ["lookup"] })
                return { kind: "finish", blocks: [{ kind: "explanation", text: "另一组件尚未核对。" }] }
            }
            if (!prompt.results.length) return toolCall("inspect_field", { targetRef: prompt.inspectionTargets[1]!.targetRef, mode: "distinct" })
            assert.partialDeepStrictEqual(prompt.results[0]?.data, { mapped: true, valueCount: 2 })
            return toolCall("plan_transform", {
                targetRef: prompt.transformTargets[denied ? 1 : 0]!.fields.find(field => field.name === "status")!.ref,
                scope: "value", output: "text", lookup: true, requirement: "使用字典显示中文名称",
            })
        },
    }), { transformTickets: tickets })
    const input = assistantInput({ current, instruction: "翻译此列", datasourceIds: [id] })
    const blocks = await assistant.turn(input, { ...turnOptions, transformProtocol: true,
        onProposal: p => proposals.push(p), record: event => events.push(event), onTranscript: t => events.push(t) })
    assert.equal(reads(), 1)
    assert.equal(proposals.length, denied ? 0 : 1)
    assert.doesNotMatch(JSON.stringify([events, blocks, proposals]), /fulfilled|已办妥|待处理/)
    assert.equal(blocks.some(b => b.kind === "draft"), false)
    const key = transformKey(input.editor!.document)
    assert.deepEqual(tickets.lookupTargets(turnOptions.session, key, "other"), [])
    assert.deepEqual(tickets.lookupTargets(turnOptions.session, key, "list"), denied ? [] : ["status"])
    if (!denied) assert.equal(proposals[0]!.candidate.spec.lookup, true)
})

test("A14–A16 scoped inspection explains WHERE, missing grants and unsupported projections even without an inspection tool", async () => {
    for (const [reason, expected] of [
        ["where", /限定条件/], ["grant", /取值授权/], ["projection", /直接投影/], ["unavailable", /当前环境/],
    ] as const) {
        const { sources, reads } = fixture()
        const document = structuredClone(current)
        const query = document.queries[0]!
        if (reason === "where") query.sql = "SELECT id, status FROM orders WHERE id > 1"
        if (reason === "projection") query.sql = "SELECT id, status FROM orders LIMIT 1"
        if (reason === "grant") {
            const schema = await sources.describe()
            for (const field of schema.preferences.access.tables[0]!.columns) field.allowAiValues = false
        }
        let calls = 0
        const assistant = new WorkspaceAssistant(reason === "unavailable" ? { ...sources, execute: undefined } : sources, () => ({
            async request(context, options) {
                calls++
                const { inspectionTargets } = context as Prompt
                assert.equal(options.tools.inspect_field, undefined)
                assert.equal(options.tools.apply_field_dictionary, undefined)
                assert.equal(inspectionTargets.length, 2)
                assert.ok(inspectionTargets.every(t => t.componentId === "list" && !t.canInspect && !t.targetRef))
                assert.doesNotMatch(JSON.stringify(inspectionTargets), /orders|SELECT|fulfilled|pending|unused|targetRef/)
                const description = inspectionTargets.find(t => t.field === "status")!.blockedReason!
                assert.match(description, expected)
                return { kind: "finish", blocks: [{ kind: "explanation", text: "核对未执行。" + description }] }
            },
        }))
        const result = await assistant.turn(assistantInput({ current: document, instruction: "核实分类可用性",
            datasourceIds: [id], targetComponentId: "list" }), turnOptions)
        assert.equal(calls, 1)
        assert.equal(reads(), 0)
        assert.ok(result[0]?.kind === "text" && result[0].modelText)
        assert.match(result[0].text, expected)
    }
})

for (const variant of ["mock", "native", "no tools left"]) test(`a single edit explains the missing dictionary without disclosing the probe: ${variant}`, async () => {
    const { sources, reads } = fixture()
    const exhausted = variant === "no tools left"
    const instruction = "翻译状态值"
    const delivery = { goal: "edit", requirements: [{ requirement: instruction }] }
    const references: string[] = []
    const reason = "字段核对完成，但没有提交字典映射，工作台未修改。"
    let calls = 0
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context, options) {
            const { inspectionTargets, results } = context as Prompt
            const decision = variant === "mock" ? undefined : await modelDecision(context, options, "native")
            if (decision) options.beforeSend(Buffer.byteLength(decision.prompt))
            if (++calls === 1) {
                const targetRef = inspectionTargets[1]!.targetRef
                assert.ok(targetRef)
                references.push(targetRef)
                const input = { targetRef, mode: "distinct" }
                return decision ? decision.calls([{ toolName: "inspect_field", input: { delivery, ...input } }]) : toolCall("inspect_field", input)
            }
            if (calls === 2 && !exhausted) {
                assert.deepEqual(Object.keys(options.tools), ["apply_field_dictionary"])
                const { data } = results[0]!
                assert.partialDeepStrictEqual(data, { status: "success" })
                assert.deepEqual(data.values.map(v => v.value), ["fulfilled", "pending"])
                references.push(...data.values.map(v => v.ref))
                const blocks = [{ kind: "question", text: "请提供映射。", options: [] }]
                return decision ? decision.calls([{ toolName: "finish_turn", input: { blocks } }]) : { kind: "finish", blocks }
            }
            assert.equal(calls, exhausted ? 2 : 3)
            assert.equal(options.finishMode, "normal")
            assert.equal(options.tools.apply_field_dictionary, undefined)
            assert.partialDeepStrictEqual(results.at(-1)?.data, { mapped: false, status: exhausted ? "mapping_budget" : "mapping_invalid" })
            const prompt = decision?.prompt ?? JSON.stringify(context)
            assert.doesNotMatch(prompt, /fulfilled|请提供映射|"values"/)
            for (const ref of references.slice(1)) assert.ok(!prompt.includes(ref))
            const blocks = [{ kind: "explanation", text: reason }]
            return decision ? decision.calls([{ toolName: "finish_turn", input: { blocks } }]) : { kind: "finish", blocks }
        },
    }), { limits: { ...defaultAssistantLimits, repairs: 0, ...(exhausted && { toolCalls: 1 }) } })
    const [reply] = await assistant.turn(assistantInput({ instruction, datasourceIds: [id],
        current, targetComponentId: "list" }), turnOptions)
    assert.equal(reads(), 1)
    assert.equal(calls, exhausted ? 2 : 3)
    assert.ok(reply?.kind === "text" && reply.modelText && reply.text === reason)
})

test("the last request can inspect a field without leaving budget for its mapping or explanation", async () => {
    const { sources, reads } = fixture()
    let calls = 0
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            assert.equal(++calls, 1)
            return toolCall("inspect_field", { targetRef: (context as Prompt).inspectionTargets[1]!.targetRef, mode: "distinct" })
        },
    }), { limits: { ...defaultAssistantLimits, modelRequests: 1 } })
    const [reply] = await assistant.turn(assistantInput({ instruction: "翻译状态值", datasourceIds: [id], current,
        targetComponentId: "list" }), turnOptions)
    assert.equal(reads(), 1)
    assert.ok(reply?.kind === "question" && reply.privateContext && !reply.modelText)
    assert.match(reply.text, /映射.*模型请求上限/)
    assert.doesNotMatch(reply.text, /pending|fulfilled/)
})

type Lookup = { columns: { name: string; targetRef?: string }[] }
test("source descriptions provide only authorized opaque references and never initiate a lookup", async () => {
    const { sources, reads } = fixture()
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context, options) {
            assert.equal(options.tools.apply_field_dictionary, undefined)
            const { results } = context as { results: { data: Lookup }[] }
            if (!results.length) return toolCall("describe_dataset", { sourceId: id, tableName: "orders" })
            assert.deepEqual(results[0]!.data.columns.map(c => [c.name, !!c.targetRef]), [["id", false], ["status", true], ["unused", true]])
            assert.doesNotMatch(JSON.stringify(results), /fulfilled|pending/)
            return { kind: "finish", blocks: [{ kind: "text", text: "已查看字段结构。" }] }
        },
    }))
    const blocks = await assistant.turn(assistantInput({ instruction: "说明订单字段", datasourceIds: [id] }), turnOptions)
    assert.equal(blocks[0]?.kind, "text")
    assert.equal(reads(), 0)
})

const submitList = () => toolCall("propose_workspace", { mode: "create", candidate: {
    version: 2, title: "记录",
    queries: [{ id: "q", datasourceId: id, sql: "SELECT id, status AS stage FROM orders" }],
    components: [{ type: "table", id: "list", title: "记录", queryId: "q", columns: [{ field: "stage", label: "阶段" }],
        controls: [{ id: "f", label: "阶段", field: "stage", operator: "eq", valueType: "text" }] }],
} })

test("creation leaves the bound field untouched without exposing values or generated labels to subsequent decisions", async () => {
    const { sources, reads } = fixture()
    const events: unknown[] = []
    let calls = 0
    let targetRef: string | undefined
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context, options) {
            calls++
            const { results } = context as Prompt
            if (options.tools.apply_field_dictionary) {
                assert.deepEqual(Object.keys(options.tools), ["apply_field_dictionary"])
                assert.equal(options.allowFinish, false)
                assert.equal(options.allowBatch, false)
                const { values } = results[0]!.data
                assert.deepEqual(values.map(v => v.value), ["fulfilled", "pending"])
                return toolCall("apply_field_dictionary", { targetRef, mappings: values.map(({ ref }, i) =>
                    ({ ref, label: i ? "待处理" : "已办妥", color: i ? "gold" : "green" })) })
            }
            assert.doesNotMatch(JSON.stringify(context), /fulfilled|待处理|已办妥/)
            if (calls === 1) return toolCall("describe_dataset", { sourceId: id, tableName: "orders" })
            if (calls === 2) {
                targetRef = (context as { results: { data: Lookup }[] }).results[0]!.data.columns[1]!.targetRef
                assert.ok(targetRef)
                return toolCall("inspect_field", { targetRef, mode: "distinct" })
            }
            assert.partialDeepStrictEqual(results[1]!.data, { targetRef, mapped: true, valueCount: 2, colorCount: 2, distinctColors: 2 })
            if (calls === 4) return toolCall("inspect_field", { targetRef, mode: "distinct" })
            return submitList()
        },
    }))
    const blocks = await assistant.turn(assistantInput({ instruction: "创建记录列表，阶段翻译并着色", datasourceIds: [id] }),
        { ...turnOptions, record: e => events.push(e), onTranscript: t => events.push(t) })
    assert.equal(reads(), 1)
    const table = assertDraft(blocks).components[0]!
    assert.ok(table.type === "table")
    assert.equal(table.controls?.[0]?.field, "stage")
    assert.deepEqual(table.columns?.[0], { field: "stage", label: "阶段" })
    assert.doesNotMatch(JSON.stringify(events), /fulfilled|已办妥|待处理/)
    assert.match(JSON.stringify(events), /"valueCount":2/)
})

test("inspection repairs identify the failing parameter, then overflow returns only controlled facts", async () => {
    const { sources } = fixture()
    const traces: TraceEvent[] = []
    const activity: AssistantActivity[] = []
    let reads = 0
    let calls = 0
    const assistant = new WorkspaceAssistant({
        ...sources,
        readDictionary: async () => ({ revision: 0, binding: "a".repeat(64), disabled: false, entries: [], removed: [] }),
        dictionaryCurrent: () => true,
        execute: async query => {
            reads++
            return Array.from({ length: query.limit }, (_, i) => ({ status: "private-value-" + i }))
        },
    }, () => ({
        async request(context) {
            const { results, validation } = context as { results: { data: Lookup }[]; validation?: Feedback[] }
            if (++calls === 1) return toolCall("describe_dataset", { sourceId: id, tableName: "orders" })
            const targetRef = results[0]!.data.columns[1]!.targetRef
            const args = { targetRef, mode: "distinct" }
            assert.doesNotMatch(JSON.stringify(validation ?? []), /private-|参数不符合工具协议/)
            if (calls === 2) return toolCall("inspect_field", { ...args, targetRef: "private-reference" })
            if (calls === 3) {
                assert.partialDeepStrictEqual(validation?.[0], { code: "inspection_target", path: ["targetRef"] })
                return toolCall("inspect_field", args)
            }
            if (calls === 4) {
                assert.partialDeepStrictEqual(validation?.[0], { code: "inspection_classification", path: ["classification"] })
                assert.match(validation![0]!.reason, /sensitivity.*dictionary/)
                return toolCall("inspect_field", { ...args, classification: { sensitivity: "normal", dictionary: "private-invalid" } })
            }
            if (calls === 5) {
                assert.partialDeepStrictEqual(validation?.[0], { code: "invalid_type", path: ["classification", "dictionary"] })
                return toolCall("inspect_field", { ...args, classification: { sensitivity: "normal", dictionary: true } })
            }
            assert.equal(calls, 6)
            assert.partialDeepStrictEqual(results[1]!.data, { status: "too_many_values", valueLimit: 20, mapped: false, valuesReturned: false })
            assert.doesNotMatch(JSON.stringify(context), /private-value-/)
            return submitList()
        },
    }))
    assertDraft(await assistant.turn(assistantInput({ instruction: "创建列表，按可用取值映射", datasourceIds: [id] }),
        { ...turnOptions, record: e => traces.push(e), onActivity: entries => activity.push(...entries) }))
    assert.equal(calls, 6)
    assert.equal(reads, 1)
    const attempts = activity.filter(e => e.kind === "tool" && e.tool === "inspect_field")
    assert.deepEqual(attempts.map(e => e.issue ?? e.inspection ?? e.code), [
        "inspection_target", "inspection_classification", "invalid_input", "too_many_values",
    ])
    assert.equal(attempts.at(-1)?.valueLimit, 20)
    assert.ok(traces.some(e => e.kind === "tool" && e.inspection === "too_many_values" && e.valueLimit === 20))
    assert.doesNotMatch(JSON.stringify({ traces, activity }), /private-|targetRef|classification\.dictionary/)
})

test("a transient inspection timeout is distinct from an empty result and carries no values", async t => {
    const { sources } = fixture()
    const scope = await prepareSources(sources, new Set([id]), signal)
    t.mock.method(scope, "inspect", async () => ({ status: "timeout" }))
    const probe = new FieldInspections(scope, current)
    const targetRef = probe.directory[1]!.targetRef
    const result = await probe.inspect({ targetRef, mode: "distinct" }, signal)
    assert.ok(result.ok)
    assert.partialDeepStrictEqual(result.data, { status: "timeout", mapped: false, valuesReturned: false })
    assert.doesNotMatch(JSON.stringify(result), /"values"|fulfilled|pending/)
})

for (const status of ["no_new_mappings", "dictionary_conflict"] as const) test(`a read yielding ${status} is cached, bounded and rechecks permission`, async () => {
    const { sources, revoke } = fixture()
    let reads = 0
    const fields = Array.from({ length: 6 }, (_, i) => "field" + i)
    const schema = fixtureSchema({ warnings: [], tables: [{ name: "orders", kind: "table" as const, columns: fields.map(name => ({ name, type: "TEXT" })) }] })
    for (const permission of schema.preferences.access.tables[0]!.columns) permission.allowAiValues = true
    const conflict = status === "dictionary_conflict"
    const scope = await prepareSources({
        ...sources, dictionaryCurrent: () => true,
        describe: async () => schema,
        execute: async query => {
            reads++
            return (conflict ? ["1"] : ["fulfilled", "pending"]).map(v => ({ [query.fields[0]!]: v }))
        },
        readDictionary: async () => ({ revision: 1, binding: "a".repeat(64), disabled: false,
            entries: conflict ? [{ value: 1, label: "source" }] : [], removed: ["fulfilled", "pending"] }),
    }, new Set([id]), signal)
    const doc = workspaceDocumentSchema.parse({ ...current,
        queries: [nativeQuery(id, "SELECT " + fields.join(", ") + " FROM orders", "orders", fields)],
        components: [{ ...current.components[0], columns: undefined }] })
    const probe = new FieldInspections(scope, doc)
    const targets = probe.directory.filter(t => t.canInspect)
    assert.equal(targets.length, 6)
    const inspect = (i: number) => probe.inspect({ targetRef: targets[i]!.targetRef, mode: "distinct", display: "refresh",
        classification: { sensitivity: "normal", dictionary: true } }, signal)
    for (let i = 0; i < 5; ++i) {
        const result = await inspect(i)
        assert.ok(result.ok)
        assert.partialDeepStrictEqual(result.data, { status, mapped: false, valuesReturned: false })
        assert.doesNotMatch(JSON.stringify(result), /没有非空值|fulfilled|pending/)
        assert.deepEqual(await inspect(i), result)
    }
    const blocked = await inspect(5)
    assert.ok(!blocked.ok)
    assert.equal(blocked.validation?.[0]?.code, "inspection_limit")
    const continued = new FieldInspections(scope, doc)
    const retry = await continued.inspect({ targetRef: continued.directory[5]!.targetRef, mode: "distinct", display: "refresh",
        classification: { sensitivity: "normal", dictionary: true } }, signal)
    assert.partialDeepStrictEqual(retry, { ok: true, data: { status } })
    revoke()
    await assert.rejects(inspect(0), { reason: "ai_source_scope_changed" })
    assert.equal(reads, 6)
})

for (const status of ["too_many_values", "timeout", "access_denied", "scope_changed"] as const) test(`an existing dictionary cannot mask ${status}`, async t => {
    const { sources } = fixture()
    const scope = await prepareSources(sources, new Set([id]), signal)
    t.mock.method(scope, "inspect", async () => ({ status }))
    const probe = new FieldInspections(scope, current)
    const targetRef = probe.directory[1]!.targetRef
    const result = await probe.inspect({ targetRef, mode: "distinct" }, signal)
    assert.partialDeepStrictEqual(result, { ok: true, data: { status, mapped: false, complete: false, valuesReturned: false } })
    assert.equal(probe.lookup("list", "status"), undefined)
})

test("repeating one inspected reference cannot disable a different authorized field", async () => {
    const { sources } = fixture()
    let calls = 0, reads = 0
    sources.execute = async () => { reads++; return [] }
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context, options) {
            const { results, validation } = context as { results: { data: Lookup }[]; validation?: Feedback[] }
            if (++calls === 1) return toolCall("describe_dataset", { sourceId: id, tableName: "orders" })
            const columns = results[0]!.data.columns
            if (calls <= 3) return toolCall("inspect_field", { targetRef: columns[1]!.targetRef, mode: "distinct" })
            if (calls === 4) {
                assert.equal(reads, 1)
                assert.partialDeepStrictEqual(validation, [{ code: "invalid_reference", path: ["targetRef"] }])
                assert.ok(options.tools.inspect_field)
                return toolCall("inspect_field", { targetRef: columns[2]!.targetRef, mode: "distinct" })
            }
            assert.equal(calls, 5)
            assert.equal(reads, 2)
            return submitList()
        },
    }))
    assertDraft(await assistant.turn(assistantInput({ instruction: "核对可用列后创建", datasourceIds: [id] }), turnOptions))
    assert.equal(calls, 5)
})

test("an empty inspection is remembered as unmapped and the usable list can still be delivered", async () => {
    const { sources } = fixture()
    sources.execute = async () => []
    let targetRef: string | undefined
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context, options) {
            assert.equal(options.tools.apply_field_dictionary, undefined)
            const { results, inspected } = context as { results: { data: Lookup }[]; inspected?: unknown }
            if (!results.length) return toolCall("describe_dataset", { sourceId: id, tableName: "orders" })
            if (!targetRef) {
                targetRef = results[0]!.data.columns[1]!.targetRef
                assert.ok(targetRef)
                return toolCall("inspect_field", { targetRef, mode: "distinct" })
            }
            assert.deepEqual(inspected, [{ targetRef, status: "empty", mapped: false }])
            assert.partialDeepStrictEqual(results[1]!.data, { status: "empty", valuesReturned: false, mapped: false })
            return submitList()
        },
    }))
    const draft = assertDraft(await assistant.turn(assistantInput({ instruction: "有取值时翻译阶段", datasourceIds: [id] }), turnOptions))
    const table = draft.components[0]!
    assert.ok(table.type === "table")
    assert.doesNotMatch(JSON.stringify(table.columns), /dictionary/)
})

test("a revoked permission during isolated mapping prevents return to the creator or delivery", async () => {
    const { sources, revoke } = fixture()
    let calls = 0
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            calls++
            if (calls === 1) return toolCall("describe_dataset", { sourceId: id, tableName: "orders" })
            if (calls === 2) return toolCall("inspect_field", {
                targetRef: (context as { results: { data: Lookup }[] }).results[0]!.data.columns[1]!.targetRef, mode: "distinct",
            })
            revoke()
            return submitList()
        },
    }))
    await assert.rejects(assistant.turn(assistantInput({ instruction: "分类着色", datasourceIds: [id] }), turnOptions),
        { reason: "ai_source_scope_changed" })
    assert.equal(calls, 3)
})

test("optional controls permit mapping but defaulted controls still restrict the target", async () => {
    const { sources } = fixture()
    const scope = await prepareSources(sources, new Set([id]), signal)
    const document = structuredClone(current)
    const list = document.components[0]!
    assert.ok(list.type === "table")
    list.controls = [{ field: "status", operator: "eq", valueType: "text", label: "阶段", id: "state" }]
    const probe = new FieldInspections(scope, document)
    assert.ok(probe.directory[1]?.targetRef)
    list.controls[0]!.defaultValue = "private"
    const blocked = new FieldInspections(scope, document).directory[1]!
    assert.equal(blocked.targetRef, undefined)
    assert.match(blocked.blockedReason!, /限定条件/)
    assert.doesNotMatch(JSON.stringify(blocked), /private/)
})

test("a direct dictionary, color edit or format operation is rejected before dispatch", () => {
    for (const column of [
        { field: "status", dictionary: [{ value: "private", label: "test" }] },
        { field: "status", format: "dictionary" },
        { field: "status", rules: [{ color: "red" }] },
    ]) assert.equal(workspaceDocumentSchema.safeParse({ ...current, components: [{ ...current.components[0], columns: [column] }] }).success, false)
})

test("references are per turn, repeated reads reuse the result, revocation blocks the cache", async () => {
    const { sources, reads, revoke } = fixture()
    const scope = await prepareSources(sources, new Set([id]), signal)
    const first = new FieldInspections(scope, current)
    const second = new FieldInspections(scope, current)
    const input = { targetRef: first.directory[1]!.targetRef, mode: "distinct" }
    assert.equal((await second.inspect(input, signal)).ok, false)
    const result = await first.inspect(input, signal)
    assert.ok(result.ok)
    assert.deepEqual(await first.inspect(input, signal), result)
    assert.equal(reads(), 1)
    assert.ok(!first.directory.some(item => item.field === "unused"))
    revoke()
    await assert.rejects(() => first.inspect(input, signal))
    assert.equal(reads(), 1)
})

test("unknown scopes, aliases and predicates never widen to a physical table", async () => {
    const { sources, reads } = fixture()
    const scope = await prepareSources(sources, new Set([id]), signal)
    for (const sql of ["SELECT id, status FROM orders WHERE id > 1", "SELECT id, unused AS status FROM orders",
        "SELECT id, status FROM orders LIMIT 1"]) {
        const document = structuredClone(current)
        document.queries[0]!.sql = sql
        const targets = new FieldInspections(scope, document).directory
        assert.ok(!targets.some(t => t.canInspect), sql)
    }
    assert.deepEqual(await inspectField(sources, { ...binding, field: "id" }, signal), { status: "access_denied" })
    assert.equal(reads(), 0)
})

test("a column dictionary can only be drafted with the issued component and value references", async () => {
    const { sources, reads } = fixture()
    const scope = await prepareSources(sources, new Set([id]), signal)
    const probe = new FieldInspections(scope, current)
    const { targetRef } = probe.directory[1]!
    const result = await probe.inspect({ mode: "distinct", targetRef }, signal)
    assert.ok(result.ok)
    const { values } = result.data as Prompt["results"][number]["data"]
    const mappings = values.map(({ ref }, i) => ({ ref, label: i ? "待处理" : "已完成" }))
    const apply = probe.tools().find(t => t.name === "apply_field_dictionary")!
    const context = { sources: [], getDataset: () => undefined, propose: () => [] }
    assert.equal(apply.execute({ targetRef, mappings }, context).ok, false)
    assert.ok(probe.beginMapping(targetRef!))
    for (const invalid of [mappings.slice(1), [mappings[0], mappings[0]], [mappings[0], { ref: "bad", label: "未知" }]]) {
        assert.equal(apply.execute({ targetRef, mappings: invalid }, context).ok, false)
    }
    assert.equal(apply.inputSchema.safeParse({ targetRef, mappings: [{ value: "a", label: "一" }] }).success, false)
    assert.equal(apply.inputSchema.safeParse({ targetRef, mappings, continueWorkspace: true }).success, false)
    const response = apply.execute({ targetRef, mappings }, context)
    assert.partialDeepStrictEqual(response, { ok: true, data: { mapped: true } })
    assert.equal(probe.lookup("list", "status")?.length, 2)
    assert.equal(probe.lookup("other", "status"), undefined)
    assert.equal(reads(), 1)
})

test("enum-only choices share the distinct probe permission, completeness and size limit", async () => {
    const { sources } = fixture()
    const schema = await sources.describe()
    const column = schema.tables[0]!.columns[1]!
    Object.assign(column, { enumValues: ["pending", "fulfilled", "returned"] })
    assert.deepEqual(await inspectField(sources, binding, signal),
        { status: "success", values: ["fulfilled", "pending", "returned"], source: "distinct_and_enum" })
    Object.assign(column, { enumValues: Array.from({ length: 20 }, (_, i) => String(i)) })
    assert.deepEqual(await inspectField(sources, binding, signal), { status: "too_many_values" })
    Object.assign(schema.preferences.access.tables[0]!.columns[1]!, { allowAiValues: false })
    assert.deepEqual(await inspectField(sources, binding, signal), { status: "access_denied" })
})

test("no partial results on overflow, unsupported values, errors or stale revisions", async () => {
    const { sources, revoke } = fixture()
    for (const [status, values] of [["empty", []], ["too_many_values", Array.from({ length: 21 }, (_, i) => String(i))],
        ["unsupported", ["ok", "x".repeat(65)]], ["unsupported", ["ok", "bad\ntext"]]] as const) {
        const result = await inspectField({ ...sources, execute: async () => values.map(status => ({ status })) }, binding, signal)
        assert.deepEqual(result, { status })
    }
    assert.deepEqual(await inspectField({ ...sources, execute: async () => { throw new Error("private error") } }, binding, signal),
        { status: "unavailable" })
    assert.deepEqual(await inspectField({ ...sources, execute: async () => { revoke(); return [{ status: "private" }] } }, binding, signal),
        { status: "scope_changed" })
})

for (const scriptFirst of [false, true]) test("D10: a brief follow-up resumes the last verified failure, script first " + scriptFirst, async t => {
    enableTransformProposals(t)
    const tickets = new TransformTickets()
    t.after(() => tickets.dispose())
    let script = scriptFirst
    const { sources } = fixture()
    const input = { ...assistantInput({ instruction: "private-instruction", datasourceIds: [id], current,
        targetComponentId: "list" }), conversationId: randomUUID() }
    let reads = 0
    let ref = ""
    let dialogueRef: string | undefined
    let revoked = false
    const assistant = new WorkspaceAssistant({
        ...sources, async execute() {
            reads++
            return Array.from({ length: 21 }, (_, i) => ({ status: "private-probe-" + i }))
        },
    }, () => ({
        async planEdit(context, options) {
            const prompt = context as { purpose?: string; transformTargets?: { fields: { ref: string }[] }[] }
            if (prompt.purpose === "write_transform") return toolCall("write_transform", { blocked: "unsupported" })
            if (script) {
                script = false
                return toolCall("plan_transform", { targetRef: prompt.transformTargets![0]!.fields[0]!.ref,
                    scope: "value", output: "text", requirement: "按指定规则显示" })
            }
            return this.request(context, options)
        },
        async request(context) {
            const prompt = context as Prompt & { instruction: string; pendingTask?: unknown }
            assert.doesNotMatch(JSON.stringify(prompt), /private-probe-/)
            if (prompt.instruction === input.instruction) {
                if (!prompt.results.length) {
                    ref = prompt.inspectionTargets.find(target => target.field === "status")!.targetRef!
                    return toolCall("inspect_field", { targetRef: ref, mode: "distinct" })
                }
                assert.partialDeepStrictEqual(prompt.results[0]?.data, { status: "too_many_values" })
                return { kind: "finish", blocks: [{ kind: "question", text: "private-question" }] }
            }
            assert.doesNotMatch(JSON.stringify(prompt), /private-question|private-instruction/)
            assert.ok(ref && !JSON.stringify(prompt).includes(ref))
            if (revoked) assert.equal(prompt.pendingTask, undefined)
            else assert.deepEqual(prompt.pendingTask, { goal: "edit", kind: "mapping_information",
                target: { componentId: "list", field: "status" }, status: "too_many_values" })
            return { kind: "finish", blocks: [{ kind: "text", text: "已核对" }] }
        },
    }), { transformTickets: tickets })
    const [question] = await assistant.turn(input, { ...turnOptions, onDialogue(value) { dialogueRef = value },
        transformProtocol: scriptFirst, onProposal() { assert.fail("unresolved script") } })
    assert.ok(question?.kind === "question" && question.privateContext && dialogueRef)
    const follow = () => assistant.turn({ ...input, requestId: randomUUID(), dialogueRef, instruction: "使用默认的" }, turnOptions)
    await follow()
    revoked = true
    const schema = await sources.describe()
    Object.assign(schema.preferences.access.tables[0]!.columns[1]!, { allowAiValues: false })
    await follow()
    assert.equal(reads, 1)
})

test("B36 shared queries retain component-local probe protections in both traversal orders", async () => {
    const { sources, reads } = fixture()
    const scope = await prepareSources(sources, new Set([id]), signal)
    const document = structuredClone(current)
    const other = document.components[1]!
    assert.ok(other.type === "table")
    other.controls = [{ id: "pick", field: "status", valueType: "text", operator: "eq", label: "条件", defaultValue: "restricted" }]
    for (const components of [document.components, document.components.toReversed()]) {
        const { directory } = new FieldInspections(scope, { ...document, components })
        const entries = directory.filter(item => item.field === "status")
        assert.ok(entries.find(item => item.componentId === "list")?.targetRef)
        assert.equal(entries.find(item => item.componentId === "other")?.canInspect, false)
        assert.doesNotMatch(JSON.stringify(entries), /restricted/)
    }
    assert.equal(reads(), 0)
})

test("B37 reusing a parsed binding cannot approve another component's filter or survive a new validation", async () => {
    const { sources } = fixture()
    const { bindings } = await prepareSources(sources, new Set([id]), signal)
    const document = structuredClone(current)
    validateWorkspaceBindings(document, bindings)
    const other = document.components[1]!
    assert.ok(other.type === "table")
    other.controls = [{ id: "pick", field: "missing", valueType: "text", operator: "eq", label: "条件" }]
    assert.throws(() => validateWorkspaceBindings(document, bindings))
    document.components[1] = { type: "count", id: "other", queryId: "q", title: "计数",
        filters: [{ field: "missing", operator: "eq", value: 1 }] }
    assert.throws(() => validateWorkspaceBindings(document, bindings))
    document.components.pop()
    validateWorkspaceBindings(document, bindings)
    document.queries[0]!.sql = "SELECT id, denied FROM orders"
    assert.throws(() => validateWorkspaceBindings(document, bindings))
    assert.throws(() => validateWorkspaceBindings(current, new Map()))
})
