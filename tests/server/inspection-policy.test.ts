import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { FieldInspections } from "../../server/ai/field-inspections.js"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { prepareSources, type GenerationSources } from "../../server/ai/generation-sources.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { prepareToolResult } from "../../server/ai/turn-proposals.js"
import { pendingTask } from "../../server/ai/turn-privacy.js"
import type { Turn } from "../../server/ai/turn-state.js"
import { inspectField } from "../../server/datasources/inspect-field.js"
import type { SourceDictionary } from "../../shared/schemas/source-dictionary.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assertDraft, assistantInput, fixturePrepareRead, fixtureSchema, toolCall, turnOptions } from "../fixtures/assistant-input.js"
import { nativeQuery } from "../fixtures/native-query.js"

const signal = new AbortController().signal
const id = "33b4d0c4-59bf-4718-a9f4-ba23ba8f7632"
const engine = "sqlite" as const
const table = "items"
const fields = Array.from({ length: 6 }, (_, i) => "f" + i)
const field = fields[0]!
const target = { id, table, field, engine, metadataRevision: 0 }
const sql = "SELECT " + fields.join(", ") + " FROM items"
const document = workspaceDocumentSchema.parse({
    version: 2, title: "分类", queries: [nativeQuery(id, sql, table, fields)],
    components: [{ id: "one", title: "甲", type: "table", queryId: "q" }],
})
const entries = (n: number) => Array.from({ length: n }, (_, i) => ({ value: "private_" + i, label: "条目" + i }))
function fixture(count: number, expanded = false) {
    const schema = fixtureSchema({ warnings: [], tables: [{ name: table, kind: "table" as const, columns: fields.map(name => ({ name, type: "TEXT" })) }] })
    for (const grant of schema.preferences.access.tables[0]!.columns) grant.allowAiValues = true
    schema.preferences.tables = [{ name: table, description: "", columns: fields.map(name => ({ name, description: "",
        analysis: { sensitivity: "normal", dictionary: true, businessRole: "类别", reason: "分类" } })) }]
    const stored: SourceDictionary = { revision: 0, binding: "b".repeat(64), entries: [], removed: [], disabled: false }
    const reads: number[] = []
    const sources: GenerationSources = {
        getPublic: source => ({ id: source, name: source, engine }), isScopeCurrent: () => true,
        describe: async () => ({ ...schema, dictionaries: stored.entries.length ? fields.map(name => ({
            table, field: name, count: stored.entries.length, disabled: false, reuse: "labels" as const,
        })) : undefined }),
        prepareRead: fixturePrepareRead,
        canExtendInspection: t => expanded && t.id === id && t.table === table,
        readDictionary: async () => structuredClone(stored),
        dictionaryCurrent: (_, snapshot) => snapshot.revision === stored.revision,
        mergeDictionary: async (_, previous, additions, _signal, check) => {
            check()
            assert.deepEqual(previous, stored)
            stored.entries.push(...additions)
            stored.revision++
            return structuredClone(stored)
        },
        execute: async query => {
            reads.push(query.limit)
            return entries(Math.min(query.limit, count)).map(row => ({ [query.fields[0]!]: row.value }))
        },
    }
    const scope = (...ids: string[]) => prepareSources(sources, new Set([id, ...ids]), signal)
    return { sources, reads, stored, schema, scope }
}

for (const [count, expanded, status] of [
    [0, false, "empty"], [1, false, "success"], [20, false, "success"], [21, false, "too_many_values"],
    [21, true, "success"], [50, true, "success"], [51, true, "too_many_values"], [100, true, "too_many_values"],
] as const) {
    test(`C01–C04 complete set ${count} expanded=${expanded}`, async () => {
        const { sources, reads } = fixture(count, expanded)
        const result = await inspectField({ ...sources, execute: sources.execute! }, target, signal, undefined, expanded ? "extended" : "distinct")
        assert.equal(result.status, status)
        assert.deepEqual(reads, [expanded ? 51 : 21])
        if (result.status === "success") assert.deepEqual(result.values, entries(count).map(row => row.value))
        else assert.deepEqual(result, { status })
    })
}

test("C05–C06 length and declared choices share the complete-set boundary", async () => {
    const { sources, schema } = fixture(50, true)
    for (const n of [64, 65]) {
        const value = "x".repeat(n)
        const result = await inspectField({ ...sources, execute: async () => [{ [field]: value }] }, target, signal)
        assert.deepEqual(result, n === 64 ? { status: "success", values: [value] } : { status: "unsupported" })
    }
    Object.assign(schema.tables[0]!.columns[0]!, { enumValues: ["private_0", "additional"] })
    assert.deepEqual(await inspectField({ ...sources, execute: sources.execute! }, target, signal, undefined, "extended"), { status: "too_many_values" })
})

test("compact and detailed discovery leave authorized dictionaries inactive without exposing values", async () => {
    for (const compact of [true, false]) {
        const { sources, stored, reads } = fixture(2)
        stored.entries.push(...entries(2))
        let decisions = 0
        const assistant = new WorkspaceAssistant(sources, () => ({
            async request(context) {
                assert.doesNotMatch(JSON.stringify(context), /private_|条目0/)
                if (++decisions === 1) return toolCall("describe_dataset", { sourceId: id, tableName: table, compact })
                assert.equal(decisions, 2)
                return toolCall("propose_workspace", { mode: "create", candidate: {
                    version: 2, title: "复用", queries: [{ id: "q", datasourceId: id, sql }], components: document.components,
                } })
            },
        }))
        const draft = assertDraft(await assistant.turn(assistantInput({ instruction: "创建表格", datasourceIds: [id] }), turnOptions))
        const list = draft.components[0]
        assert.ok(list?.type === "table")
        assert.equal(list.columns, undefined)
        assert.deepEqual(reads, [])
    }
})

test("an isolated receipt discloses no entries and only the verified output can use it", async () => {
    const { scope, stored } = fixture(2)
    stored.entries = entries(2)
    const probe = new FieldInspections(await scope(), document)
    const receipt = await probe.inspect({ targetRef: probe.directory[0]!.targetRef, mode: "distinct" }, signal)
    assert.partialDeepStrictEqual(receipt, { data: { mapped: true } })
    assert.doesNotMatch(JSON.stringify([receipt, probe.progress]), /private_|条目/)
    assert.deepEqual(probe.lookup("one", field), entries(2))
    assert.equal(probe.lookup("one", fields[1]!), undefined)
    assert.equal(probe.lookup("other", field), undefined)
})

test("C07 six saved dictionaries are reusable without spending one probe", async () => {
    const { scope, stored, reads } = fixture(1)
    stored.entries = entries(1)
    const probe = new FieldInspections(await scope())
    for (const f of fields) assert.ok(probe.sourceRef(id, table, f))
    assert.equal(probe.lookup("one", field), undefined)
    assert.deepEqual(reads, [])
    const edit = new FieldInspections(await scope(), document)
    for (const { targetRef } of edit.directory) {
        assert.partialDeepStrictEqual(await edit.inspect({ targetRef, mode: "distinct" }, signal), { ok: true, data: { mapped: true } })
    }
    assert.deepEqual(edit.progress?.inspectionBudget, { fieldsRemaining: 5, valuesRemaining: 100 })
    assert.deepEqual(reads, [])
})

for (const display of ["refresh", "distinct_colors"] as const)
    test(`C07 a reused snapshot can be followed by ${display} on the same reference`, async () => {
        const { scope, stored, reads } = fixture(2)
        stored.entries = entries(1)
        const probe = new FieldInspections(await scope(), document)
        const targetRef = probe.directory[0]!.targetRef!
        const args = { targetRef, mode: "distinct" }
        const first = await probe.inspect(args, signal)
        assert.partialDeepStrictEqual(first, { data: { mapped: true, valueCount: 1 } })
        assert.deepEqual(reads, [])
        assert.equal(probe.blocked(targetRef, "distinct", "recommended"), true)
        assert.equal(probe.blocked(targetRef, "distinct", display), false)
        const next = await probe.inspect({ ...args, display }, signal)
        assert.ok(next.ok)
        const values = (next.data as { values: { value: string }[] }).values
        assert.deepEqual(values.map(row => row.value), display === "refresh" ? ["private_1"] : ["private_0", "private_1"])
        assert.equal(probe.blocked(targetRef, "distinct", "refresh"), true)
        assert.deepEqual(reads, [21])
    })

test("C07/C10 a failed refresh never leaves a staged or default binding, even when a retry omits display", async () => {
    const { sources, scope, stored } = fixture(1)
    stored.entries = entries(1)
    let reads = 0
    sources.execute = async () => { reads++; throw new Error("private_driver") }
    const probe = new FieldInspections(await scope())
    const targetRef = probe.sourceRef(id, table, field)!.targetRef
    const args = { targetRef, mode: "distinct" }
    assert.partialDeepStrictEqual(await probe.inspect(args, signal), { data: { mapped: true } })
    const refresh = await probe.inspect({ ...args, display: "refresh" }, signal)
    assert.partialDeepStrictEqual(refresh, { data: { mapped: false, status: "unavailable", retryable: true } })
    assert.partialDeepStrictEqual(await probe.inspect(args, signal), { data: { mapped: false, status: "unavailable" } })
    assert.equal(reads, 2)
    assert.equal(probe.lookup("one", field), undefined)
})

test("C08 a refresh blocked by the physical field limit discards the older snapshot", async () => {
    const { scope, stored, reads } = fixture(0)
    stored.entries = entries(1)
    const probe = new FieldInspections(await scope(), document)
    const args = { targetRef: probe.directory[0]!.targetRef, mode: "distinct" }
    assert.partialDeepStrictEqual(await probe.inspect(args, signal), { data: { mapped: true } })
    for (const { targetRef } of probe.directory.slice(1))
        await probe.inspect({ targetRef, mode: "distinct", display: "refresh" }, signal)
    assert.partialDeepStrictEqual(await probe.inspect({ ...args, display: "refresh" }, signal), { ok: false, validation: [{ code: "inspection_limit" }] })
    assert.equal(reads.length, 5)
    assert.equal(probe.lookup("one", field), undefined)
})

for (const location of ["removed", "saved"] as const)
    test(`C13 a type collision with a ${location} key is rejected before isolated mapping`, async () => {
        const { scope, stored, sources } = fixture(2)
        const prior = { value: 1, label: "人工" }
        const copy = structuredClone(document)
        const list = copy.components[0]!
        assert.ok(list.type === "table")
        if (location === "saved") stored.entries = [prior]
        if (location === "removed") stored.removed = [prior.value]
        sources.execute = async () => [{ [field]: "private_other" }, { [field]: "1" }]
        const probe = new FieldInspections(await scope(), copy)
        const args = { targetRef: probe.directory[0]!.targetRef!, mode: "distinct", display: "refresh" }
        const response = await probe.inspect(args, signal)
        assert.partialDeepStrictEqual(response, { data: { status: "dictionary_conflict", mapped: false, valuesReturned: false } })
        assert.doesNotMatch(JSON.stringify(response), /private_other|人工|"values"/)
        assert.equal(probe.active, false)
        assert.equal(probe.beginMapping(args.targetRef), undefined)
        assert.equal(probe.progress?.inspectionBudget.valuesRemaining, 100)
        assert.equal(stored.revision, 0)
    })

test("C08 the sixth physical field resumes in another turn, aliases do not reset access", async () => {
    const { scope, reads } = fixture(0)
    const repeated = { ...document, components: [...document.components, { ...document.components[0]!, id: "two" }] }
    const probe = new FieldInspections(await scope(), repeated)
    const inspect = (i: number) => probe.inspect({ targetRef: probe.directory[i]!.targetRef, mode: "distinct" }, signal)
    for (let i = 0; i < 5; ++i) assert.partialDeepStrictEqual(await inspect(i), { data: { status: "empty" } })
    assert.partialDeepStrictEqual(await inspect(6), { data: { status: "previously_inspected" } })
    const turn = {
        context: { surface: "edit" }, inspections: probe, signal, check: () => signal.throwIfAborted(), lastSpecialist: "script",
        transformPlan: { pending: () => ({ componentId: "one", field: "f0", missing: "unsupported" }) },
    } as unknown as Turn
    const submit = (targetRef: string) => {
        const args = { targetRef, mode: "distinct" }
        return prepareToolResult(turn, { kind: "call", tool: "inspect_field", args }, { ok: true, data: args })
    }
    assert.equal((await submit("unknown")).ok, false)
    assert.equal(pendingTask(turn)?.kind, "transform")
    assert.partialDeepStrictEqual(await submit(probe.directory[5]!.targetRef!), { ok: false, validation: [{ code: "inspection_limit" }] })
    assert.deepEqual(pendingTask(turn), { goal: "edit", kind: "mapping_information", target: { componentId: "one", field: "f5" },
        status: "field_budget_exhausted" })
    assert.deepEqual(probe.pending(), { componentId: "one", field: "f5", status: "field_budget_exhausted" })
    assert.equal(reads.length, 5)
    const next = new FieldInspections(await scope(), repeated)
    assert.partialDeepStrictEqual(await next.inspect({ targetRef: next.directory[5]!.targetRef, mode: "distinct" }, signal), { data: { status: "empty" } })
    assert.equal(reads.length, 6)
})

test("twelve distinct physical fields share the turn allowance across sources", async () => {
    const { scope, reads } = fixture(0)
    const other = randomUUID()
    const probes = new FieldInspections(await scope(other))
    for (let i = 0; i < fields.length * 2; i++) {
        const sourceId = i % 2 ? other : id
        const targetRef = probes.sourceRef(sourceId, table, fields[Math.floor(i / 2)]!)!.targetRef
        const result = await probes.inspect({ targetRef, mode: "distinct" }, signal)
        if (i < 5) assert.partialDeepStrictEqual(result, { ok: true, data: { status: "empty" } })
        else assert.partialDeepStrictEqual(result, { ok: false, validation: [{ code: "inspection_limit" }] })
    }
    assert.equal(reads.length, 5)
    assert.equal(probes.progress?.inspectionBudget.fieldsRemaining, 0)
})

test("C09 an approved script leaves authorized raw inputs inspectable", async () => {
    const { scope } = fixture(1)
    for (const input of ["value", "row", "page"] as const) {
        const copy = structuredClone(document)
        const component = copy.components[0]!
        assert.ok(component.type === "table")
        component.transforms = [{ target: field, kind: "browser-js", version: 1, output: "text", scope: input,
            id: randomUUID(), digest: "a".repeat(43), bindingFingerprint: "b".repeat(43) }]
        const probe = new FieldInspections(await scope(), copy)
        assert.equal(probe.directory[0]!.canInspect, true)
        assert.doesNotMatch(JSON.stringify(probe.directory), /bindingFingerprint|digest|browser-js/)
        assert.equal(probe.directory[1]!.canInspect, true)
    }
})

test("C10 one transient retry is shared across aliases and rechecks access", async () => {
    const { sources, scope, schema } = fixture(1)
    let reads = 0
    sources.execute = async () => { reads++; throw new Error("private_driver") }
    const probe = new FieldInspections(await scope(), document)
    const input = { targetRef: probe.directory[0]!.targetRef, mode: "distinct" }
    const first = await probe.inspect(input, signal)
    assert.doesNotMatch(JSON.stringify(first), /private_/)
    assert.partialDeepStrictEqual(first, { data: { status: "unavailable", retryable: true } })
    const last = await probe.inspect(input, signal)
    assert.deepEqual(await probe.inspect(input, signal), last)
    assert.equal(reads, 2)
    const next = new FieldInspections(await scope(), document)
    const repeat = () => next.inspect({ ...input, targetRef: next.directory[0]!.targetRef }, signal)
    await repeat()
    schema.preferences.access.tables[0]!.columns[0]!.allowAiValues = false
    assert.partialDeepStrictEqual(await repeat(), { data: { status: "access_denied", valuesReturned: false } })
    assert.equal(reads, 3)
})

test("C11/C16/C18 only granted, approved fields of the named source can use extended mode", async () => {
    const { sources, schema, scope, reads } = fixture(25, true)
    const other = randomUUID()
    const probes = new FieldInspections(await scope(other))
    assert.equal(probes.sourceRef(id, table, field)?.allowExtended, true)
    const second = probes.sourceRef(other, table, field)!
    assert.equal(second.allowExtended, undefined)
    assert.partialDeepStrictEqual(await probes.inspect({ targetRef: second.targetRef, mode: "extended" }, signal),
        { ok: false, validation: [{ code: "inspection_mode" }] })
    for (const sensitivity of ["sensitive", "uncertain"] as const) {
        schema.preferences.tables[0]!.columns[0]!.analysis!.sensitivity = sensitivity
        assert.deepEqual(await inspectField({ ...sources, execute: sources.execute! }, target, signal, undefined, "extended"),
            { status: "unsupported" })
    }
    schema.preferences.access.tables[0]!.columns[0]!.allowAiValues = false
    assert.deepEqual(await inspectField({ ...sources, execute: sources.execute! }, target, signal, undefined, "extended"),
        { status: "access_denied" })
    assert.deepEqual(reads, [])
})

test("C13/C14 removed keys count toward capacity before sending any values", async () => {
    const { scope, stored } = fixture(1)
    stored.removed = Array.from({ length: 99 }, (_, i) => "old" + i)
    stored.entries = [{ value: "pinned", label: "人工", manualLabel: true, manualColor: true }]
    const probe = new FieldInspections(await scope(), document)
    const failed = await probe.inspect({ targetRef: probe.directory[0]!.targetRef, mode: "distinct", display: "refresh" }, signal)
    assert.partialDeepStrictEqual(failed, { data: { status: "dictionary_full", valuesReturned: false } })
    assert.doesNotMatch(JSON.stringify(failed), /pinned|private_|old\d/)
})

test("C17 bind only explicitly selected outputs, respecting per-copy palette requests", async () => {
    const { scope, stored, reads } = fixture(1)
    stored.entries = [{ ...entries(1)[0]!, color: "gold", manualColor: true }]
    const copies = { ...document, components: ["a", "b", "c"].map(n => ({ ...document.components[0]!, id: n })) }
    const probe = new FieldInspections(await scope(), copies)
    for (const componentId of ["a", "c"]) {
        const targetRef = probe.directory.find(entry => entry.componentId === componentId && entry.field === field)?.targetRef
        await probe.inspect({ targetRef, mode: "distinct", display: componentId === "c" ? "labels" : "recommended" }, signal)
    }
    assert.deepEqual(["a","b","c"].map(id => probe.lookup(id, field)), [[{ ...entries(1)[0]!, color: "gold" }], undefined, entries(1)])
    assert.deepEqual(reads, [])
})

type Prompt = {
    results: { data: { status: string; retryable?: boolean; allowExtended?: boolean; targetRef: string;
        columns: { targetRef: string }[]; values: { ref: string }[] } }[]
    inspectionBudget?: { valuesRemaining: number }
}
for (const n of [8, 50, 51]) test(`C03/C04/C10/C15 planner follows actual retry and extension feedback, ${n} values`, async () => {
    const { sources, reads, stored } = fixture(n, true)
    const run = sources.execute!
    let initial = true
    sources.execute = async (...args) => {
        if (initial) { initial = false; throw new Error("private_driver") }
        return run(...args)
    }
    let mappings = 0
    const trace: unknown[] = []
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context, options) {
            const { results, inspectionBudget } = context as Prompt
            if (options.tools.apply_field_dictionary) {
                mappings++
                const { targetRef, values } = results[0]!.data
                assert.equal(values.length, n)
                assert.deepEqual(Object.keys(options.tools), ["apply_field_dictionary"])
                return toolCall("apply_field_dictionary", { targetRef, reusable: true,
                    mappings: values.map(({ ref }, i) => ({ ref, label: "译名" + i })) })
            }
            assert.doesNotMatch(JSON.stringify(context), /private_|译名\d/)
            if (!results.length) return toolCall("describe_dataset", { sourceId: id, tableName: table })
            const data = results.at(-1)!.data
            const targetRef = results[0]!.data.columns[0]!.targetRef
            if (results.length === 1 || data.retryable || data.allowExtended)
                return toolCall("inspect_field", { targetRef, mode: data.allowExtended ? "extended" : "distinct",
                    display: n === 8 ? "distinct_colors" : "recommended" })
            assert.equal(inspectionBudget?.valuesRemaining, n === 51 ? 100 : 100 - n)
            if (n === 51) assert.partialDeepStrictEqual(data, { status: "too_many_values", valueLimit: 50, valuesReturned: false })
            else if (n === 8) assert.partialDeepStrictEqual(data, { status: "palette_limit", colorLimit: 7, mapped: true })
            else assert.partialDeepStrictEqual(data, { status: "success", valueCount: 50, mapped: true })
            return toolCall("propose_workspace", { mode: "create", candidate: {
                version: 2, title: "类别", queries: [{ id: "q", datasourceId: id, sql }],
                components: document.components,
            } })
        },
    }))
    const draft = assertDraft(await assistant.turn(assistantInput({ instruction: "建表，按可用分类映射", datasourceIds: [id] }),
        { ...turnOptions, record: event => trace.push(event), onTranscript: item => trace.push(item) }))
    assert.deepEqual(reads, n === 8 ? [21] : [21, 51])
    assert.equal(mappings, n === 51 ? 0 : 1)
    const list = draft.components[0]
    assert.ok(list?.type === "table")
    assert.equal(stored.entries.length, 0)
    assert.doesNotMatch(JSON.stringify(list), /private_|译名|dictionary/)
    assert.doesNotMatch(JSON.stringify(trace), /private_|译名\d/)
    if (n === 51) assert.match(JSON.stringify(trace), /"valueLimit":50/)
    else assert.ok(trace.some(event => JSON.stringify(event).includes(`"valueCount":${n}`)))
})

test("C12 revocation during the private mapping of 50 items invalidates every staged result", async () => {
    const { sources, stored } = fixture(50, true)
    let current = true
    let calls = 0
    sources.isScopeCurrent = () => current
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context, options) {
            calls++
            const { results } = context as Prompt
            if (calls === 1) return toolCall("describe_dataset", { sourceId: id, tableName: table })
            if (calls === 2) return toolCall("inspect_field", { targetRef: results[0]!.data.columns[0]!.targetRef, mode: "extended" })
            assert.ok(options.tools.apply_field_dictionary)
            const { targetRef, values } = results[0]!.data
            assert.equal(values.length, 50)
            current = false
            return toolCall("apply_field_dictionary", { targetRef, reusable: true, mappings: values.map(({ ref }) => ({ ref, label: "分类" })) })
        },
    }))
    await assert.rejects(assistant.turn(assistantInput({ instruction: "生成分类", datasourceIds: [id] }), turnOptions),
        { reason: "ai_source_scope_changed" })
    assert.equal(calls, 3)
    assert.equal(stored.revision, 0)
})

test("C15 the model can explain an impossible palette, excluding recovered transient errors and private entries", async () => {
    const { sources } = fixture(8, true)
    const execute = sources.execute!
    let reads = 0
    sources.execute = async (...args) => {
        if (++reads === 1) throw new Error("private_transient")
        return execute(...args)
    }
    const message = "8 项要求颜色各不相同，当前字典只有 7 种颜色，尚未应用。"
    let explanations = 0
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context, options) {
            const { results } = context as Prompt
            if (options.finishMode === "explanation") {
                explanations++
                const { inspections } = context as { inspections: { inspection: string; reason: string }[] }
                assert.deepEqual(inspections.map(item => item.inspection), ["palette_limit"])
                assert.match(inspections[0]!.reason, /7/)
                assert.doesNotMatch(JSON.stringify(context), /private_|targetRef|unavailable|译名/)
                return { kind: "finish", blocks: [{ kind: "explanation", text: message }] }
            }
            if (options.tools.apply_field_dictionary) {
                const { targetRef, values } = results[0]!.data
                return toolCall("apply_field_dictionary", { targetRef, mappings: values.map(({ ref }) => ({ ref, label: "译名" })) })
            }
            if (!results.length) return toolCall("describe_dataset", { sourceId: id, tableName: table })
            if (results.length === 1 || results.at(-1)!.data.retryable)
                return toolCall("inspect_field", { targetRef: results[0]!.data.columns[0]!.targetRef, mode: "distinct", display: "distinct_colors" })
            assert.equal(results.at(-1)!.data.status, "palette_limit")
            return toolCall("propose_workspace", { mode: "missing" })
        },
    }), { limits: { ...defaultAssistantLimits, repairs: 0 } })
    const [reply] = await assistant.turn(assistantInput({ instruction: "每项颜色不同", datasourceIds: [id] }), turnOptions)
    assert.equal(explanations, 1)
    assert.ok(reply?.kind === "text" && reply.modelText && reply.text === message)
})

test("each private send, including a repair, shares the 100-item ceiling", async () => {
    const { scope, reads } = fixture(50, true)
    const probe = new FieldInspections(await scope())
    const ref = probe.sourceRef(id, table, field)!.targetRef
    const first = await probe.inspect({ targetRef: ref, mode: "extended" }, signal)
    assert.partialDeepStrictEqual(first, { data: { status: "success" } })
    probe.beginMapping(ref)
    probe.chargeMapping()
    probe.chargeMapping()
    assert.throws(() => probe.chargeMapping())
    probe.finishMapping(ref, { ok: true, data: { status: "value_budget_exhausted" } })
    const blocked = await probe.inspect({ targetRef: probe.sourceRef(id, table, "f1")!.targetRef, mode: "extended" }, signal)
    assert.partialDeepStrictEqual(blocked, { data: { status: "value_budget_exhausted", valuesReturned: false } })
    assert.deepEqual(reads, [51])
})

test("multiple complete fields cannot return a partial set to fit the remaining disclosure allowance", async () => {
    const { scope, reads } = fixture(40, true)
    const probe = new FieldInspections(await scope())
    for (const f of fields.slice(0, 3)) {
        const targetRef = probe.sourceRef(id, table, f)!.targetRef
        const result = await probe.inspect({ targetRef, mode: "extended" }, signal)
        if (f === "f2") {
            assert.partialDeepStrictEqual(result, { data: { status: "value_budget_exhausted", valuesReturned: false } })
            assert.doesNotMatch(JSON.stringify(result), /private_/)
        } else {
            assert.partialDeepStrictEqual(result, { data: { status: "success" } })
            probe.beginMapping(targetRef)
            probe.chargeMapping()
            probe.finishMapping(targetRef, { ok: true, data: { status: "success", mapped: true } })
        }
    }
    assert.equal(probe.progress?.inspectionBudget.valuesRemaining, 20)
    assert.deepEqual(reads, [51, 51, 51])
})
