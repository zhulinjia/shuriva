import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { assistantResponseSchema, type AssistantResponse } from "../../shared/schemas/assistant-turn.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import type { SourceDictionary } from "../../shared/schemas/source-dictionary.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { aiFailure } from "../../server/ai/failure.js"
import { FieldInspections } from "../../server/ai/field-inspections.js"
import { dictionaryReuse } from "../../server/datasources/dictionary-policy.js"
import type { Expected } from "../../server/ai/delivery-checklist.js"
import type { TraceEvent } from "../../shared/schemas/assistant-trace.js"
import { prepareSources, type GenerationSources } from "../../server/ai/generation-sources.js"
import { assertDraft, assistantInput, fixturePrepareRead, fixtureSchema, toolCall, turnOptions } from "../fixtures/assistant-input.js"
import { nativeQuery } from "../fixtures/native-query.js"

const id = randomUUID()
const target = { sourceId: id, tableName: "items" }
const original = { value: "hidden-entry", label: "人工设定", color: "gold" as const }
const current = workspaceDocumentSchema.parse({
    version: 2, title: "明细",
    queries: [nativeQuery(id, "SELECT stage FROM items", "items", ["stage"])],
    components: [{ type: "table", id: "list", title: "记录", queryId: "q",
        columns: [{ field: "stage", width: 213, format: "dictionary", dictionary: [original] }] }],
})
function source() {
    const schema = fixtureSchema({ warnings: [], tables: [{ name: "items", kind: "table" as const, columns: [
        { name: "stage", type: "TEXT" },
    ] }] })
    const grant = schema.preferences.access.tables[0]!.columns[0]!
    grant.allowAiValues = true
    schema.preferences.tables = [{ name: "items", description: "", columns: [{ name: "stage", description: "",
        analysis: { sensitivity: "normal", businessRole: "阶段", reason: "分类", dictionary: true } }] }]
    const stored: SourceDictionary = { binding: "a".repeat(64), revision: 3, disabled: false,
        entries: [{ ...original, manualLabel: true, manualColor: true }], removed: ["removed"] }
    let probes = 0
    let reads = 0
    let writes = 0
    const sources: GenerationSources = {
        getPublic: () => ({ id, name: "明细库", engine: "sqlite" }),
        isScopeCurrent: () => true, prepareRead: fixturePrepareRead,
        describe: async () => ({ ...schema, dictionaries: stored.revision === 0 ? undefined : [
            { table: "items", field: "stage", count: stored.entries.length, disabled: stored.disabled, reuse: dictionaryReuse(stored) },
        ] }),
        readDictionary: async t => {
            assert.equal(t.table, "items")
            assert.equal(t.field, "stage")
            reads++
            return structuredClone(stored)
        },
        mergeDictionary: async (field, expected, additions, _signal, check, assessment) => {
            check()
            assert.deepEqual(expected, stored)
            if (expected.revision === 0) assert.deepEqual(assessment, {
                classification, binding: expected.binding, metadataRevision: field.metadataRevision,
            })
            writes++
            stored.entries.push(...additions)
            stored.revision++
            return structuredClone(stored)
        },
        dictionaryCurrent: (_target, previous) => previous.revision === stored.revision,
        execute: async () => {
            probes++
            return [{ stage: original.value }, { stage: "removed" }, { stage: "new-entry" }]
        },
    }
    return { sources, schema, stored, grant, counts: () => ({ probes, reads, writes }) }
}

type Target = { targetRef: string; sourceDictionary?: number; dictionaryHint?: string; dictionaryReuse?: string }
type Observations = { inspectionTargets: Target[]; results: {
    data: { columns: Target[]; targetRef: string; values: { value: string; ref: string }[] }
}[] }
const create = (projection = "stage") => toolCall("propose_workspace", { mode: "create", candidate: {
    version: 2, title: "记录",
    queries: [{ id: "q", datasourceId: id, sql: "SELECT " + projection + " AS state FROM items" }],
    components: [{ type: "table", id: "list", title: "记录", queryId: "q", columns: [{ field: "state", label: "阶段" }] }],
} })
const input = () => assistantInput({ instruction: "查看记录", datasourceIds: [id] })
const lookup = () => toolCall("describe_dataset", target)

const classification = { sensitivity: "normal", dictionary: true }
const initial = [
    { value: original.value, label: "初审", color: "gold" },
    { value: "removed", label: "复审", color: "blue" },
    { value: "new-entry", label: "结案", color: "green" },
]

function unclassifiedSource(hasPriorAnalysis = false) {
    const fixture = source()
    const { stored, schema, grant } = fixture
    grant.permissionOrigin = "user"
    if (hasPriorAnalysis) delete schema.preferences.tables[0]!.columns[0]!.analysis!.dictionary
    else schema.preferences.tables = []
    stored.revision = 0
    stored.entries = []
    stored.removed = []
    return fixture
}

test("a failed private dictionary request returns a usable draft without writing or leaking values", async () => {
    const { sources, counts } = unclassifiedSource()
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context, options) {
            if (options.tools.apply_field_dictionary) throw aiFailure("ai_provider_unavailable")
            const { results } = context as Observations
            assert.doesNotMatch(JSON.stringify(context), /hidden-entry|new-entry/)
            if (!results.length) return lookup()
            if (results.length === 1) return toolCall("inspect_field", {
                targetRef: results[0]!.data.columns[0]!.targetRef, mode: "distinct", classification,
            })
            assert.partialDeepStrictEqual(results.at(-1)!.data, { mapped: false, status: "unavailable" })
            return create()
        },
    }))
    const table = assertDraft(await assistant.turn(input(), turnOptions)).components[0]!
    assert.ok(table.type === "table")
    assert.equal(table.columns?.[0]?.dictionary, undefined)
    assert.deepEqual(counts(), { probes: 1, reads: 1, writes: 0 })
})

for (const mode of ["create", "edit", "local", "aggregate"] as const) {
    test("first use of an existing field without a dictionary decision: " + mode, async () => {
        const edit = mode === "edit"
        const { sources, stored, counts, schema } = unclassifiedSource(edit)
        const before = structuredClone(schema.preferences)
        const events: unknown[] = []
        const assistant = new WorkspaceAssistant(sources, () => ({
            async request(context, options) {
                const { inspectionTargets, results } = context as Observations
                assert.equal(counts().writes, 0)
                if (options.tools.apply_field_dictionary) {
                    assert.deepEqual(Object.keys(options.tools), ["apply_field_dictionary"])
                    assert.equal(options.allowFinish, false)
                    const { targetRef, values } = results[0]!.data
                    assert.deepEqual(values.map(v => v.value), initial.map(v => v.value))
                    return toolCall("apply_field_dictionary", { targetRef, reusable: mode !== "local",
                        mappings: values.map(({ ref }, i) => ({ ref, label: initial[i]!.label, color: initial[i]!.color })) })
                }
                assert.doesNotMatch(JSON.stringify(context), /hidden-entry|new-entry|初审|复审|结案/)
                if (!edit && !results.length) return lookup()
                if (results.length === (edit ? 0 : 1)) {
                    const field = edit ? inspectionTargets[0]! : results[0]!.data.columns[0]!
                    assert.equal(field.sourceDictionary, undefined)
                    assert.equal(field.dictionaryHint, "classify")
                    return toolCall("inspect_field", { targetRef: field.targetRef, mode: "distinct", classification,
                        display: "distinct_colors" })
                }
                assert.partialDeepStrictEqual(results.at(-1)!.data, { mapped: true, distinctColors: 3 })
                if (!edit) return create(mode === "aggregate" ? "COUNT(stage)" : "stage")
                return toolCall("propose_workspace", { mode: "operations", candidate: { operations: [
                    { type: "table.columns", componentId: "list", columns: [{ field: "stage", format: "dictionary" }] },
                ] } })
            },
        }))
        const plain = structuredClone(current)
        const list = plain.components[0]!
        assert.ok(list.type === "table")
        list.columns = [{ field: "stage", width: 213 }]
        const task = edit ? assistantInput({ instruction: "翻译阶段", datasourceIds: [id], current: plain }) : input()
        const table = assertDraft(await assistant.turn(task, { ...turnOptions,
            record: event => events.push(event), onTranscript: transcript => events.push(transcript) })).components[0]!
        assert.ok(table.type === "table")
        assert.deepEqual(table.columns?.[0]?.dictionary, mode === "aggregate" ? undefined : initial)
        if (edit) assert.equal(table.columns?.[0]?.width, 213)
        assert.doesNotMatch(JSON.stringify(events), /hidden-entry|new-entry|初审|复审|结案/)
        assert.deepEqual(schema.preferences, before)
        const persist = mode === "create" || edit
        assert.deepEqual(counts(), { probes: 1, reads: 1, writes: persist ? 1 : 0 })
        assert.deepEqual(stored.entries, persist ? initial : [])
        if (!persist) return

        for (const explicit of [false, true]) {
            const next = new WorkspaceAssistant(sources, () => ({
                async request(context, options) {
                    assert.equal(options.tools.apply_field_dictionary, undefined)
                    assert.doesNotMatch(JSON.stringify(context), /hidden-entry|new-entry|初审|复审|结案/)
                    const { results } = context as Observations
                    if (!results.length) return lookup()
                    const field = results[0]!.data.columns[0]!
                    assert.equal(field.sourceDictionary, initial.length)
                    if (explicit && results.length === 1) return toolCall("inspect_field", {
                        targetRef: field.targetRef, mode: "distinct", display: "distinct_colors",
                    })
                    return create()
                },
            }))
            const reused = assertDraft(await next.turn(input(), turnOptions)).components[0]!
            assert.ok(reused.type === "table")
            assert.deepEqual(reused.columns?.[0]?.dictionary, initial)
        }
        assert.deepEqual(counts(), { probes: 1, reads: 3, writes: 1 })
        assert.equal(stored.revision, 1)
    })
}

for (const decision of ["sensitive", "uncertain", "not-category", "missing", "denied", "excluded"] as const) {
    test("on-demand classification cannot trigger an unsafe or unauthorized probe: " + decision, async () => {
        const { sources, grant, counts, schema } = unclassifiedSource(decision === "excluded")
        if (decision === "denied") grant.allowAiValues = false
        if (decision === "excluded") schema.preferences.tables[0]!.columns[0]!.analysis!.dictionary = false
        const signal = new AbortController().signal
        const scope = await prepareSources(sources, new Set([id]), signal)
        const inspections = new FieldInspections(scope)
        const targetRef = inspections.sourceRef(id, "items", "stage")?.targetRef
        if (decision === "denied") assert.equal(targetRef, undefined)
        else assert.ok(targetRef)
        const assessment = decision === "missing" ? undefined : {
            sensitivity: decision === "sensitive" || decision === "uncertain" ? decision : "normal",
            dictionary: decision !== "not-category",
        }
        const result = await inspections.inspect({ targetRef: targetRef ?? "forged", mode: "distinct", classification: assessment }, signal)
        if (decision === "denied" || decision === "missing") assert.equal(result.ok, false)
        else assert.partialDeepStrictEqual(result, { ok: true, data: { mapped: false } })
        assert.equal(inspections.active, false)
        assert.deepEqual(counts(), { probes: 0, reads: 0, writes: 0 })
    })
}

for (const mode of ["default", "explicit", "distinct_colors", "labels", "original", "disabled", "denied"] as const) {
    test("source dictionary snapshot through an output alias: " + mode, async () => {
        const { sources, counts, stored, grant } = source()
        if (mode === "disabled") stored.disabled = true
        if (mode === "denied") grant.allowAiValues = false
        const assistant = new WorkspaceAssistant(sources, () => ({
            async request(context) {
                assert.doesNotMatch(JSON.stringify(context), /hidden-entry|人工设定|new-entry|removed/)
                const { results } = context as Observations
                if (!results.length) return toolCall("describe_dataset", { ...target,
                    delivery: { goal: "create", requirements: [{ requirement: "查看记录" }], ...(mode === "original" && { dictionaryStyle: mode }) } })
                const field = results[0]!.data.columns[0]!
                assert.equal(field.sourceDictionary, ["denied", "disabled"].includes(mode) ? undefined : 1)
                assert.equal(field.dictionaryReuse, ["denied", "disabled"].includes(mode) ? undefined : "labels")
                if (results.length === 1 && (mode === "explicit" || mode === "labels" || mode === "distinct_colors")) {
                    return toolCall("inspect_field", { targetRef: field.targetRef, mode: "distinct", ...(mode !== "explicit" && { display: mode }) })
                }
                return create()
            },
        }))
        const doc = assertDraft(await assistant.turn(input(), turnOptions))
        const table = doc.components[0]!
        assert.ok(table.type === "table")
        const skip = ["disabled", "denied", "original"].includes(mode)
        assert.deepEqual(table.columns?.[0]?.dictionary, skip ? undefined :
            [mode === "labels" ? { value: original.value, label: original.label } : original])
        assert.deepEqual(counts(), { probes: 0, reads: skip ? 0 : 1, writes: 0 })
    })
}

test("failure to inspect a new enum option cannot convert two old labels into complete coverage", async () => {
    const { stored, sources, schema, counts } = source()
    stored.entries.push({ value: "other", label: "另一项", color: "blue" })
    Object.assign(schema.tables[0]!.columns[0]!, { enumValues: [original.value, "other", "extra-choice"] })
    sources.execute = async () => { throw new Error("private probe failure") }
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            assert.doesNotMatch(JSON.stringify(context), /private probe failure|extra-choice|hidden-entry|人工设定/)
            const { results } = context as Observations
            if (!results.length) return lookup()
            if (results.length === 1) return toolCall("inspect_field", {
                targetRef: results[0]!.data.columns[0]!.targetRef, mode: "distinct", display: "distinct_colors",
            })
            assert.partialDeepStrictEqual(results[1]!.data, { status: "unavailable" })
            return create()
        },
    }))
    const table = assertDraft(await assistant.turn(input(), turnOptions)).components[0]!
    assert.ok(table.type === "table")
    assert.equal(table.columns?.[0]?.dictionary, undefined)
    assert.equal(counts().writes, 0)
})

test("a manual color clear before binding triggers review of a single unmet goal, with no automatic recoloring", async () => {
    const { stored, counts, sources } = source()
    stored.entries.push({ value: "other", label: "另一项", color: "blue" })
    let reviews = 0
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context, options) {
            const { results, expected } = context as Observations & { expected?: Expected[] }
            if (options.tools.review_delivery) {
                reviews++
                assert.ok(expected?.[0]?.issue)
                return toolCall("review_delivery", { decision: "deliver", items: [
                    { taskId: "t1", status: "blocked", reason: "现有配色不完整", suggestion: "请确认是否允许补色" },
                ] })
            }
            if (!results.length) return toolCall("describe_dataset", { ...target,
                delivery: { goal: "create", requirements: [{ requirement: "阶段配色", proof: "dictionary" }] } })
            assert.equal(results[0]!.data.columns[0]!.dictionaryReuse, "distinct_colors")
            delete stored.entries[1]!.color
            stored.entries[1]!.manualColor = true
            stored.revision++
            return toolCall("propose_workspace", { ...create().args, targets: [
                { taskId: "t1", componentId: "list", kind: "dictionary", field: "state", colors: "distinct" },
            ] })
        },
    }))
    let feedback: AssistantResponse["feedback"]
    const doc = assertDraft(await assistant.turn(input(), { ...turnOptions, onFeedback: value => { feedback = value } }))
    assert.equal(reviews, 1)
    assert.equal(feedback?.taskProgress?.items[0]?.status, "blocked")
    const table = doc.components[0]!
    assert.ok(table.type === "table")
    assert.equal(table.columns?.[0]?.dictionary?.[1]?.color, undefined)
    assert.deepEqual(counts(), { probes: 0, reads: 1, writes: 0 })
})

test("reuse describes only known enum choices, respecting removals, manual clears and duplicate tones", () => {
    const { stored } = source()
    stored.entries.push({ value: "next", label: "下一步", color: "blue" })
    assert.equal(dictionaryReuse(stored, ["next", "removed", original.value]), "distinct_colors")
    assert.equal(dictionaryReuse(stored, ["other"]), "incomplete")
    stored.entries[1]!.color = original.color
    assert.equal(dictionaryReuse(stored), "labels")
    delete stored.entries[1]!.color
    stored.entries[1]!.manualColor = true
    assert.equal(dictionaryReuse(stored), "labels")
    stored.disabled = true
    assert.equal(dictionaryReuse(stored), undefined)
})

for (const colors of ["distinct", "none"] as const) {
    test("one structure decision, one direct projection and one independent review for " + colors, async () => {
        const { stored, counts, sources } = source()
        stored.entries.push({ value: "another-entry", label: "通过", color: "blue" })
        const prior = structuredClone(stored)
        const events: TraceEvent[] = []
        const assistant = new WorkspaceAssistant(sources, () => ({
            async request(context, options) {
                assert.doesNotMatch(JSON.stringify(context), /hidden-entry|another-entry|人工设定|removed-entry/)
                const { results, expected } = context as Observations & { expected?: Expected[] }
                if (options.tools.review_delivery) {
                    assert.equal(expected?.length, 2)
                    assert.ok(expected?.every(e => !e.issue && e.possibleRefs.length))
                    return toolCall("review_delivery", { decision: "deliver",
                        items: expected.map(e => ({ taskId: e.taskId, status: "completed", refs: e.possibleRefs })) })
                }
                if (!results.length) {
                    assert.ok(Object.hasOwn(context as object, "directory"))
                    return toolCall("describe_dataset", { ...target, delivery: { goal: "create", requirements: [
                        { requirement: "记录列表", proof: "component" }, { requirement: "显示阶段", proof: "dictionary" },
                    ] } })
                }
                assert.equal(results[0]!.data.columns[0]!.dictionaryReuse, "distinct_colors")
                assert.ok(!Object.hasOwn(context as object, "directory"))
                return toolCall("propose_workspace", { ...create().args, targets: [
                    { taskId: "t1", componentId: "list", kind: "component" },
                    { taskId: "t2", componentId: "list", kind: "dictionary", field: "state", colors },
                ] })
            },
        }))
        const doc = assertDraft(await assistant.turn(input(), { ...turnOptions, record: event => events.push(event) }))
        assert.deepEqual(events.filter(e => e.kind === "model").map(e => e.tool),
            ["describe_dataset", "propose_workspace", "review_delivery"])
        assert.ok(events.some(e => e.kind === "timing" && e.phase === "preflight" && e.ok))
        assert.equal(events.filter(e => e.kind === "timing" && e.phase === "recheck").length, 3)
        const table = doc.components[0]!
        assert.ok(table.type === "table")
        assert.deepEqual(table.columns?.[0]?.dictionary, prior.entries.map(({ value, label, color }) =>
            ({ value, label, ...(colors === "distinct" && { color }) })))
        assert.deepEqual(counts(), { probes: 0, reads: 1, writes: 0 })
        assert.deepEqual(stored, prior)
    })
}

for (const reusable of [true, false]) test("only reusable additions persist after a verified proposal: " + reusable, async () => {
    const { sources, counts, stored } = source()
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context, options) {
            const { results } = context as Observations
            if (options.tools.apply_field_dictionary) {
                const { values, targetRef } = results[0]!.data
                assert.deepEqual(values.map(v => v.value), ["new-entry"])
                return toolCall("apply_field_dictionary", { targetRef, reusable,
                    mappings: [{ ref: values[0]!.ref, label: "新增阶段", color: "green" }] })
            }
            assert.doesNotMatch(JSON.stringify(context), /hidden-entry|人工设定|new-entry|新增阶段|removed/)
            if (!results.length) return lookup()
            if (results.length === 1) return toolCall("inspect_field", { targetRef: results[0]!.data.columns[0]!.targetRef,
                mode: "distinct", display: "refresh" })
            assert.equal(counts().writes, 0)
            return create()
        },
    }))
    const doc = assertDraft(await assistant.turn(input(), turnOptions))
    const table = doc.components[0]!
    assert.ok(table.type === "table")
    assert.deepEqual(table.columns?.[0]?.dictionary, [original, { value: "new-entry", label: "新增阶段", color: "green" }])
    assert.deepEqual(counts(), { probes: 1, reads: 1, writes: reusable ? 1 : 0 })
    assert.equal(stored.entries.length, reusable ? 2 : 1)
})

for (const scope of ["source", "workspace"] as const) test("one correction, explicit scope " + scope, async () => {
    const { sources, counts, stored } = source()
    let feedback: AssistantResponse["feedback"]
    const logs: unknown[] = []
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            const { inspectionTargets, results } = context as Observations
            if (!results.length) return toolCall("inspect_field", { mode: "distinct", targetRef: inspectionTargets[0]!.targetRef,
                delivery: { goal: scope === "source" ? "dictionary" : "edit", requirements: [{ requirement: "更名" }] },
                correction: { scope, current: "人工设定", label: "手动更正", color: null } })
            return toolCall("propose_workspace", { mode: "operations", candidate: { operations: [
                { type: "table.columns", componentId: "list", columns: [{ field: "stage", format: "dictionary" }] },
            ] } })
        },
    }))
    const blocks = await assistant.turn(assistantInput({ instruction: "调整显示名称", datasourceIds: [id], current }), {
        ...turnOptions, onFeedback: value => { feedback = value }, onTranscript: v => logs.push(v), record: v => logs.push(v),
    })
    assert.equal(counts().writes, 0)
    assert.equal(stored.entries[0]!.label, original.label)
    assert.doesNotMatch(JSON.stringify(logs), /人工设定|手动更正|hidden-entry/)
    if (scope === "source") {
        assert.equal(blocks[0]?.kind, "text")
        const response = assistantResponseSchema.parse({ traceId: randomUUID(), requestId: randomUUID(), blocks, feedback })
        assert.deepEqual(response.feedback?.dictionaryProposal?.request.change, { value: original.value, revision: 3,
            binding: stored.binding, action: "edit", label: "手动更正", color: null })
    } else {
        assert.equal(feedback?.dictionaryProposal, undefined)
        const table = assertDraft(blocks).components[0]!
        assert.ok(table.type === "table")
        assert.equal(table.columns?.[0]?.width, 213)
        assert.deepEqual(table.columns?.[0]?.dictionary, [{ value: original.value, label: "手动更正" }])
    }
})

test("a deliberate absence of color and manual translations survive an explicit request for distinct colors", async () => {
    const { sources, stored, counts } = source()
    delete stored.entries[0]!.color
    stored.entries.push({ value: "new-entry", label: "另一项", color: "blue" })
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            const { results } = context as Observations
            if (!results.length) return lookup()
            if (results.length === 1) return toolCall("inspect_field", { targetRef: results[0]!.data.columns[0]!.targetRef,
                mode: "distinct", display: "distinct_colors" })
            return create()
        },
    }))
    const doc = assertDraft(await assistant.turn(input(), turnOptions))
    const table = doc.components[0]!
    assert.ok(table.type === "table")
    assert.deepEqual(table.columns?.[0]?.dictionary, [{ value: original.value, label: original.label }, stored.entries[1]])
    assert.deepEqual(counts(), { probes: 0, reads: 1, writes: 0 })
})

test("a workspace goal cannot be switched to a source correction at delivery", async () => {
    const { sources, counts } = source()
    let calls = 0
    let feedback: AssistantResponse["feedback"]
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            const { results } = context as Observations
            if (++calls === 1) return toolCall("describe_dataset", { ...target, delivery: { goal: "create", requirements: [{ requirement: "查看记录" }] } })
            if (calls === 2) return toolCall("inspect_field", { targetRef: results[0]!.data.columns[0]!.targetRef,
                mode: "distinct", correction: { scope: "source", current: original.value, label: "篡改" } })
            return create()
        },
    }))
    assertDraft(await assistant.turn(input(), { ...turnOptions, onFeedback: f => { feedback = f } }))
    assert.equal(feedback?.dictionaryProposal, undefined)
    assert.equal(counts().writes, 0)
})

test("concurrent changes prevent an old mapping from being delivered", async () => {
    const { sources, stored } = source()
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            const { results } = context as Observations
            if (!results.length) return lookup()
            if (results.length === 1) return toolCall("inspect_field", { targetRef: results[0]!.data.columns[0]!.targetRef, mode: "distinct" })
            stored.revision++
            return create()
        },
    }))
    await assert.rejects(() => assistant.turn(input(), turnOptions), { reason: "ai_source_scope_changed" })
})
