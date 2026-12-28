import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { inspectField } from "../../server/datasources/inspect-field.js"
import { applyStructure } from "../../server/workspaces/editing/structure.js"
import { FieldInspections } from "../../server/ai/field-inspections.js"
import { prepareSources, type GenerationSources } from "../../server/ai/generation-sources.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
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
    inspectionTargets: { targetRef?: string; field: string; componentId: string; canInspect: boolean }[]
    results: { data: { targetRef: string; values: { ref: string; value: string }[] } }[]
}

test("a component-scoped turn translates distinct values using references, preserving every unrelated setting", async () => {
    const { sources, reads } = fixture()
    const events: unknown[] = []
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context, options) {
            const { inspectionTargets, results } = context as Prompt
            assert.deepEqual(inspectionTargets.map(c => [c.componentId, c.field, c.canInspect]), [["list", "id", false], ["list", "status", true]])
            const targetRef = inspectionTargets[1]!.targetRef
            if (!results.length) return toolCall("inspect_field", { targetRef, mode: "distinct" })
            assert.deepEqual(Object.keys(options.tools), ["apply_field_dictionary"])
            const { data } = results[0]!
            assert.deepEqual(data.values.map(v => v.value), ["fulfilled", "pending"])
            return toolCall("apply_field_dictionary", { targetRef, mappings: data.values.map(({ ref }, index) =>
                ({ ref, label: index ? "待处理" : "已完成", color: index ? "orange" : "green" })) })
        },
    }))
    const blocks = await assistant.turn(assistantInput({ instruction: "订单状态翻译为中文并区分颜色", datasourceIds: [id],
        current, targetComponentId: "list" }), { ...turnOptions, record: event => events.push(event), onTranscript: t => events.push(t) })
    assert.equal(reads(), 1)
    const draft = blocks[0]
    assert.ok(draft?.kind === "draft", JSON.stringify(blocks))
    const expected = structuredClone(current)
    const list = expected.components[0]!
    assert.ok(list.type === "table")
    list.columns!.push({ field: "status", format: "dictionary", dictionary: [
        { value: "fulfilled", label: "已完成", color: "green" }, { value: "pending", label: "待处理", color: "orange" }] })
    assert.deepEqual(draft.document, expected)
    assert.equal(blocks.length, 1)
    assert.doesNotMatch(JSON.stringify(events), /fulfilled|pending|已完成|待处理/)
    assert.match(JSON.stringify(events), /"valueCount":2/)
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

test("creation maps a single direct output by lineage without exposing values or generated labels to subsequent decisions", async () => {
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
    assert.deepEqual(table.columns?.[0], { field: "stage", label: "阶段", format: "dictionary", dictionary: [
        { value: "fulfilled", label: "已办妥", color: "green" }, { value: "pending", label: "待处理", color: "gold" }] })
    assert.doesNotMatch(JSON.stringify(events), /fulfilled|已办妥|待处理/)
    assert.match(JSON.stringify(events), /"valueCount":2/)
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
            assert.deepEqual(inspected, [{ targetRef, mapped: false }])
            return submitList()
        },
    }))
    const draft = assertDraft(await assistant.turn(assistantInput({ instruction: "有取值时翻译阶段", datasourceIds: [id] }), turnOptions))
    const table = draft.components[0]!
    assert.ok(table.type === "table")
    assert.equal(table.columns?.[0]?.dictionary, undefined)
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
    assert.equal(new FieldInspections(scope, document).directory[1]?.targetRef, undefined)
})

test("a single edit can remove dictionary colors, keeping translations and manual layout, and add a filter without a scan", async () => {
    const { sources, reads } = fixture()
    const before = structuredClone(current)
    const list = before.components[0]!
    assert.ok(list.type === "table")
    list.columns!.push({ field: "status", width: 218, format: "badge",
        dictionary: [{ value: "fulfilled", label: "已办妥", color: "green" }, { value: "pending", label: "待处理", color: "gold" }] })
    list.controls = [{ field: "status", operator: "eq", valueType: "text", label: "阶段", id: "state" }]
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            assert.doesNotMatch(JSON.stringify(context), /fulfilled|已办妥|待处理/)
            return toolCall("propose_workspace", { mode: "operations", candidate: { operations: [
                { type: "table.columns", componentId: "list", clearDictionaryColors: true, columns: [{ field: "status", format: "dictionary" }] },
                { type: "component.update", componentId: "list", changes: { controls: [
                    { field: "status", operator: "eq", label: "阶段", id: "state" }, { field: "id", operator: "eq" },
                ] } },
            ] } })
        },
    }))
    const draft = assertDraft(await assistant.turn(assistantInput({ instruction: "保留译名，取消颜色，增加编号筛选", datasourceIds: [id], current: before }), turnOptions))
    const result = draft.components[0]!
    assert.ok(result.type === "table")
    assert.deepEqual(result.columns?.[1], { field: "status", width: 218, format: "dictionary",
        dictionary: [{ value: "fulfilled", label: "已办妥" }, { value: "pending", label: "待处理" }] })
    assert.deepEqual(result.controls?.[0], list.controls[0])
    assert.equal(result.controls?.[1]?.field, "id")
    assert.equal(list.columns![1]!.dictionary![0]!.color, "green")
    assert.equal(reads(), 0)
    const replaced = applyStructure(before, [
        { type: "table.columns", componentId: "list", clearDictionaryColors: true, columns: [{ field: "status", format: "dictionary" }] },
        { type: "query.replace", query: nativeQuery(id, "SELECT id, unused AS status FROM orders", "orders", ["id", "status"]) },
    ])
    assert.ok("issue" in replaced && replaced.issue.path.includes("clearDictionaryColors"))
})

for (const checkpoint of [false, true]) test(`compound edit isolates field values and accepts both operations (checkpoint=${checkpoint})`, async () => {
    const { sources, reads } = fixture()
    const before = structuredClone(current)
    const list = before.components[0]!
    assert.ok(list.type === "table")
    list.columns!.push({ field: "status", width: 211, format: "dictionary",
        dictionary: [{ value: "fulfilled", label: "人工译名", color: "green" }, { value: "pending", label: "待处理", color: "gold" }] })
    const events: unknown[] = []
    const delivery = { goal: "edit", requirements: [
        { requirement: "移除颜色", proof: "dictionary" }, { requirement: "筛选编号", proof: "control" },
    ] }
    const filter = { type: "component.update", componentId: "list", changes: { controls: [{ field: "id", operator: "eq" }] } }
    let staged = false
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context, options) {
            const { inspectionTargets, results } = context as Prompt
            assert.doesNotMatch(JSON.stringify(context), /人工译名|待处理/)
            if (options.tools.apply_field_dictionary) {
                assert.deepEqual(Object.keys(options.tools), ["apply_field_dictionary"])
                const { targetRef, values } = results[0]!.data
                return toolCall("apply_field_dictionary", { targetRef, mappings: values.map(({ ref }) =>
                    ({ ref, label: "保留标签", color: null })) })
            }
            assert.doesNotMatch(JSON.stringify(context), /fulfilled|保留标签/)
            if (options.tools.review_delivery) {
                const { facts } = context as { facts: { ref: string; kind: string; colored?: number }[] }
                const dictionary = facts.find(f => f.kind === "dictionary")!
                const control = facts.find(f => f.kind === "control")!
                assert.equal(dictionary.colored, 0)
                return toolCall("review_delivery", { decision: "deliver", items: [dictionary, control].map((f, i) =>
                    ({ taskId: "t" + (i + 1), status: "completed", refs: [f.ref] })) })
            }
            if (checkpoint && !staged) {
                staged = true
                return toolCall("propose_workspace", { delivery, mode: "operations", candidate: { operations: [filter] },
                    checkpoint: true, taskProgress: { items: [
                        { id: "a", requirement: "移除颜色", status: "pending" },
                        { id: "b", requirement: "筛选编号", status: "completed", componentIds: ["list"] },
                    ] } })
            }
            if (!results.length) {
                if (checkpoint) assert.ok((context as { checkpoint?: unknown }).checkpoint)
                assert.ok(options.tools.inspect_field)
                return toolCall("inspect_field", { targetRef: inspectionTargets[1]!.targetRef, mode: "distinct", ...(!staged && { delivery }) })
            }
            assert.partialDeepStrictEqual(results[0]!.data, { componentId: "list", field: "status", mapped: true, colorCount: 0 })
            return toolCall("propose_workspace", { mode: "operations", targets: [
                { taskId: "t1", componentId: "list", kind: "dictionary", field: "status", colors: "none" },
                { taskId: "t2", componentId: "list", kind: "control", field: "id", operator: "eq" },
            ], candidate: { operations: [
                { type: "table.columns", componentId: "list", columns: [{ field: "status", format: "dictionary" }] },
                filter,
            ] } })
        },
    }))
    const draft = assertDraft(await assistant.turn(assistantInput({ instruction: "移除颜色，增加编号筛选", datasourceIds: [id], current: before }),
        { ...turnOptions, record: e => events.push(e), onTranscript: t => events.push(t) }))
    assert.equal(reads(), 1)
    const table = draft.components[0]!
    assert.ok(table.type === "table")
    assert.deepEqual(table.columns?.[1], { field: "status", width: 211, format: "dictionary",
        dictionary: [{ value: "fulfilled", label: "人工译名" }, { value: "pending", label: "待处理" }] })
    assert.equal(table.controls?.[0]?.field, "id")
    assert.deepEqual(draft.components[1], before.components[1])
    assert.doesNotMatch(JSON.stringify(events), /fulfilled|保留标签|人工译名|待处理/)
    assert.match(JSON.stringify(events), /review_delivery/)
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
    for (const invalid of [mappings.slice(1), [mappings[0], mappings[0]], [mappings[0], { ref: "bad", label: "未知" }]]) {
        assert.equal(apply.execute({ targetRef, mappings: invalid }, context).ok, false)
    }
    assert.equal(apply.inputSchema.safeParse({ targetRef, mappings: [{ value: "a", label: "一" }] }).success, false)
    assert.equal(apply.inputSchema.safeParse({ targetRef, mappings, continueWorkspace: true }).success, false)
    const response = apply.execute({ targetRef, mappings }, context)
    assert.deepEqual(response, { ok: true, data: { applied: true } })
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
