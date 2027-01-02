import { WorkspaceAssistant } from "../../server/ai/service.js"
import { strict as assert } from "node:assert"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { MAX_ASSISTANT_DATASOURCES } from "../../shared/assistant-limits.js"
import { assistantResponseSchema } from "../../shared/schemas/assistant-turn.js"
import type { DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import { AssistantEvidence } from "../../server/ai/evidence.js"
import { prepareSources, type GenerationSources } from "../../server/ai/generation-sources.js"
import { ServiceError } from "../../server/errors.js"
import { listDatasets } from "../../server/ai/tools/list-datasets.js"
import { fixtureAccess, fixturePrepareRead, assistantInput, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"

const id = randomUUID()
const other = randomUUID()
const session = randomUUID()
const signal = new AbortController().signal
const stale = { reason: "ai_source_scope_changed" }

function schemaFor(table: string): DatasourceSchema {
    return {
        tables: [{ name: table, kind: "table", columns: [{ name: "id", type: "INTEGER", primaryKeyPosition: 1 }] }],
        preferences: { ...emptyDatasourcePreferences(), access: fixtureAccess({ [table]: ["id"] }) },
        warnings: [],
    }
}

function fixture(entries: Map<string, DatasourceSchema>) {
    const reads: string[] = []
    const sources: GenerationSources = {
        getPublic: (id) => entries.has(id) ? { id, name: id, engine: "sqlite" } : null,
        describe: async (id) => {
            reads.push(id)
            const schema = entries.get(id)
            if (!schema) throw new ServiceError("unavailable", "private")
            return structuredClone(schema)
        },
        prepareRead: fixturePrepareRead,
        isScopeCurrent: (id, revision, snapshot) => {
            const schema = entries.get(id)
            return schema?.preferences.revision === revision && schema.fileRevision === snapshot
        },
    }
    return { sources, reads, evidence: new AssistantEvidence(sources) }
}

test("catalog lookup checks authorized database columns and descriptions, without promoting columns into evidence", () => {
    const context = {
        sources: [{ id, tables: [{ name: "ledger" }] }, { id: other, tables: [{ name: "other" }] }],
        getDataset: (sourceId: string, name: string) => {
            assert.equal(sourceId, id)
            return { name, engine: "mysql" as const, relations: [], warnings: [], columns: [
                { name: "receiptNo", type: "TEXT", description: "凭证号码" },
            ] }
        },
    }
    for (const [search, matches] of [["RECEIPTNO", 1], ["凭证", 1], ["restricted-note", 0], ["unavailable", 0]] as const) {
        const result = listDatasets.execute({ sourceId: id, search }, context)
        assert.ok(result.ok)
        assert.equal(result.data.datasets.length, matches)
        assert.doesNotMatch(JSON.stringify(result.data), /receiptNo|凭证号码|restricted-note|hiddenNote/)
    }
})

test("the first page offers scoped name hints for later matches without adding any evidence rows", () => {
    const tables = Array.from({ length: 23 }, (_, i) => ({ name: "event" + i }))
    tables.push({ name: "entity" }, { name: "unrelated" })
    const context = { sources: [{ id, tables }, { id: other, tables: [{ name: "entity_other" }] }], getDataset: () => undefined }
    const page = listDatasets.execute({ sourceId: id, search: "e" }, context)
    assert.ok(page.ok)
    assert.equal(page.data.datasets.length, 20)
    assert.equal(page.data.nextCursor, 20)
    assert.deepEqual(page.data.availableTables, tables.slice(20).map(({ name }) => ({ sourceId: id, tableName: name })))
    const filtered = listDatasets.execute({ sourceId: id, search: "event" }, context)
    assert.ok(filtered.ok)
    assert.equal(filtered.data.availableTables?.length, 3)
    const more = listDatasets.execute({ sourceId: id, cursor: 20 }, context)
    assert.ok(more.ok)
    assert.equal(more.data.availableTables, undefined)
    assert.equal(more.data.datasets[3]?.tableName, "entity")
})

test("catalog hints are bounded by item count and serialized UTF-8 bytes", () => {
    for (const prefix of ["t", "表".repeat(43) + "xx"]) {
        const tables = Array.from({ length: 70 }, (_, i) => ({ name: prefix + String(i).padStart(2, "0") }))
        const result = listDatasets.execute({ search: "no-match" }, { sources: [{ id, tables }], getDataset: () => undefined })
        assert.ok(result.ok && result.data.catalogTruncated && result.data.availableTables)
        const hints = result.data.availableTables
        assert.equal(hints.length, prefix === "t" ? 64 : 59)
        assert.ok(Buffer.byteLength(JSON.stringify(hints)) <= 12_000)
    }
})

test("a literal search miss suggests only authorized table names and still requires current field evidence", async () => {
    const schema = schemaFor("hidden")
    const names = Array.from({ length: 26 }, (_, index) => "source_" + index)
    const tableName = names[25]!
    for (const name of names) schema.tables.push(...schemaFor(name).tables)
    schema.preferences.access = fixtureAccess(Object.fromEntries(names.map(name => [name, ["id"]])))
    const { sources } = fixture(new Map([[id, schema], [other, schemaFor("other_scope")]]))
    const target = { sourceId: id, tableName }
    const miss = toolCall("list_datasets", { sourceId: id, search: "没有字面匹配" })
    const inspect = toolCall("describe_dataset", target)
    const list = toolCall("propose_workspace", { create: { queries: [{ datasourceId: id, sql: "SELECT id FROM " + tableName }], components: [{ type: "table" }] } })
    const input = assistantInput({ instruction: "显示用户列表", datasourceIds: [id, other] })
    const seen: MockContext[] = []
    const steps: unknown[] = [miss, inspect, list]
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            seen.push(context as MockContext)
            return steps.shift()
        },
    }))
    const [draft] = await assistant.turn(input, turnOptions)
    assert.ok(draft?.kind === "draft" && draft.mode==="create" && draft.presentation===undefined && draft.document.version===3)
    assert.equal(draft.document.queries[0]?.table, tableName)
    assert.deepEqual(seen[0]?.results, [])
    assert.deepEqual(seen[1]?.results[0]?.data, {
        datasets: [], nextCursor: null, catalogTruncated: false,
        availableTables: names.map((name) => ({ sourceId: id, tableName: name })),
    })
    // The first directory covers both selected sources. After an explicit
    // source-scoped search, only that search can supply table suggestions.
    assert.deepEqual((seen[0] as MockContext & { directory: unknown }).directory, [
        { sourceId: id, tables: names.map(tableName => ({ tableName })) },
        { sourceId: other, tables: [{ tableName: "other_scope" }] },
    ])
    assert.doesNotMatch(JSON.stringify(seen), /hidden/)
    assert.doesNotMatch(JSON.stringify(seen.slice(1)), /other_scope/)
    steps.push(miss, miss, { kind: "finish", blocks: [{ kind: "evidence", ref: "r1" }] })
    const [empty] = await assistant.turn(input, turnOptions)
    assert.ok(empty?.kind === "evidence" && !empty.rows.length && !empty.pageRef)
    assert.doesNotMatch(JSON.stringify(seen.at(-1)), /other_scope|hidden/)
    assert.partialDeepStrictEqual(seen.at(-1), { reusedReads: [{ noMatch: true, ref: "r1" }] })
    steps.push(miss, toolCall("list_datasets", { sourceId: id }), { kind: "finish", blocks: [{ kind: "evidence", ref: "r2" }] })
    const [catalog] = await assistant.turn(input, turnOptions)
    assert.ok(catalog?.kind === "evidence" && catalog.pageRef)
    const last = await assistant.evidencePage(turnOptions.session, catalog.pageRef, signal, () => true)
    const rows = [...catalog.rows, ...last.rows]
    assert.deepEqual(rows.map(({ cells }) => cells[1]), names)
    const objectRef = rows.at(-1)?.objectRef
    assert.deepEqual(rows.at(-1)?.focus, target)
    assert.ok(objectRef)
    steps.push(miss, inspect, list)
    const [selected] = await assistant.turn({ ...input, continuation: { objectRef } }, turnOptions)
    assert.equal(selected?.kind, "draft")
    assert.doesNotMatch(JSON.stringify(seen.slice(-3)), /directory|other_scope|hidden/)
    assert.deepEqual(seen.at(-2)?.results[0]?.data, {
        datasets: [], nextCursor: null, catalogTruncated: false, availableTables: [target],
    })
})

test("assistant evidence is rebuilt from the filtered projection and narrowed to the confirmed source and table", async () => {
    const schema = schemaFor("订单")
    schema.tables[0]!.columns.push({ name: "secret", type: "TEXT", comment: "private" })
    schema.tables.push(...schemaFor("hidden").tables, ...schemaFor("other").tables)
    schema.preferences.access = fixtureAccess({ "订单": ["id"], other: ["id"] })
    const entries = new Map([[id, schema], [other, schemaFor("订单")]])
    const { sources, reads, evidence } = fixture(entries)
    const selected = new Set(entries.keys())
    const scope = await prepareSources(sources, selected, signal)
    assert.equal(JSON.stringify(scope.scopeSummary()).includes("订单"), false)
    const list = evidence.block(session, scope, "list_datasets", {}, "r1")!
    assert.deepEqual(list.rows.map(({ cells }) => cells[1]), ["订单", "other", "订单"])
    const ref = list.rows[0]!.objectRef!
    const selection = evidence.resolve(session, ref, selected)
    assert.deepEqual(selection.target, { sourceId: id, tableName: "订单" })
    reads.length = 0
    const narrowed = await prepareSources(sources, selected, signal, selection.target)
    evidence.assertCurrent(narrowed, selection)
    assert.deepEqual(reads, [id])
    assert.equal(narrowed.bindings.has(other), false)
    assert.deepEqual(narrowed.toolSources()[0]?.tables.map(({ name }) => name), ["订单"])
    assert.equal(narrowed.getDataset(id, "other"), undefined)
    const block = evidence.block(session, narrowed, "describe_dataset", selection.target, "r2")!
    assert.deepEqual(block.rows[0]?.cells, ["id", "INTEGER", "未知", "1", ""])
    assert.doesNotMatch(JSON.stringify([block, list]), /private|secret|hidden/)
    assistantResponseSchema.parse({ requestId: randomUUID(), traceId: randomUUID(), blocks: [list, block] })
    assert.throws(() => evidence.block(session, narrowed, "describe_dataset", { sourceId: other, tableName: "订单" }, "r3"), stale)
    assert.throws(() => evidence.resolve("other-session", ref, selected), stale)
    assert.throws(() => evidence.resolve(session, ref, new Set([other])), stale)
    assert.throws(() => evidence.resolve(session, ref, selected, "page"), stale)
    assert.throws(() => evidence.resolve(session, ref + "x", selected), stale)
    assert.throws(() => new AssistantEvidence(sources).resolve(session, ref, selected), stale)
    entries.delete(id)
    assert.throws(() => evidence.resolve(session, ref, selected), stale)
    assert.throws(() => scope.assertScopeCurrent(), stale)
})

test("empty AI scope and partial schema never provide draft bindings, while a healthy independent source remains usable", async () => {
    const empty = schemaFor("private")
    empty.preferences.access = fixtureAccess({})
    const partial = schemaFor("limited")
    partial.warnings.push({ code: "columns_truncated", message: "private" })
    const partialId = randomUUID()
    const offlineId = randomUUID()
    const entries = new Map([[id, schemaFor("valid")], [other, empty], [partialId, partial], [offlineId, schemaFor("offline")]])
    const { sources, evidence } = fixture(entries)
    const describe = sources.describe
    sources.describe = async (sourceId, signal) => {
        if (sourceId === offlineId) throw new ServiceError("unavailable", "private")
        return describe(sourceId, signal)
    }
    const scope = await prepareSources(sources, new Set(entries.keys()), signal)
    assert.deepEqual([...scope.bindings.keys()], [id])
    assert.deepEqual(scope.scopeSummary().map(({ id }) => id), [id, partialId])
    assert.ok(scope.modelWarnings.length > 0)
    for (const source of entries.keys()) assert.ok(scope.modelWarnings.every((message) => !message.includes(source)))
    const list = evidence.block(session, scope, "list_datasets", {}, "r1")!
    assert.ok(list.warning?.includes("不完整") && list.warning.includes("无法读取") && list.warning.includes("没有可供"))
    assert.doesNotMatch(JSON.stringify(list), /private/)
    assert.deepEqual(list.rows.map(({ cells }) => cells[1]), ["valid", "limited"])
    const none = await prepareSources(sources, new Set([other]), signal)
    assert.deepEqual(none.toolSources(), [])
    assert.equal(none.bindings.size, 0)
    await assert.rejects(prepareSources(sources, new Set([offlineId]), signal), { code: "unavailable" })
    await assert.rejects(prepareSources(sources, new Set([other]), signal, { sourceId: id, tableName: "valid" }), stale)
})

test("independent descriptions overlap within one selection, preserve order and repeat on a fresh scope check", async () => {
    const ids = Array.from({ length: MAX_ASSISTANT_DATASOURCES + 1 }, () => randomUUID())
    const { sources, reads } = fixture(new Map(ids.map(key => [key, schemaFor("records")])))
    const describe = sources.describe
    let active = 0
    let maximum = 0
    const finished: string[] = []
    sources.describe = async sourceId => {
        maximum = Math.max(maximum, ++active)
        const result = await describe(sourceId)
        if (sourceId === ids[0]) await new Promise<void>(resolve => setImmediate(resolve))
        finished.push(sourceId)
        active--
        return result
    }
    const scope = await prepareSources(sources, new Set(ids), signal)
    assert.ok(maximum > 1 && maximum <= MAX_ASSISTANT_DATASOURCES)
    assert.notEqual(finished[0], ids[0])
    assert.deepEqual(scope.sourceIds(), ids)
    await scope.assertStructureCurrent(signal)
    assert.deepEqual(reads, [...ids, ...ids])
})

test("scope checks reject revocation during another source's read and cancellation interrupts every pending read", async () => {
    const entries = new Map([[id, schemaFor("events")], [other, schemaFor("other")]])
    const { sources } = fixture(entries)
    const describe = sources.describe
    sources.describe = async sourceId => {
        const result = await describe(sourceId)
        if (sourceId === other) entries.get(id)!.preferences.revision++
        return result
    }
    await assert.rejects(prepareSources(sources, new Set(entries.keys()), signal), stale)
    const controller = new AbortController()
    const stopped = new Set<string>()
    sources.describe = (sourceId, current) => new Promise((_resolve, reject) => {
        current!.addEventListener("abort", () => { stopped.add(sourceId); reject(current!.reason) }, { once: true })
        if (sourceId === id) queueMicrotask(() => controller.abort())
    })
    await assert.rejects(prepareSources(sources, new Set(entries.keys()), controller.signal), { name: "AbortError" })
    assert.deepEqual(stopped, new Set(entries.keys()))
})

test("version and physical schema are both checked on evidence reuse", async () => {
    const schema = schemaFor("demo")
    const selected = new Set([id])
    const { sources, evidence } = fixture(new Map([[id, schema]]))
    const scope = await prepareSources(sources, selected, signal)
    const ref = evidence.block(session, scope, "list_datasets", {}, "one")!.rows[0]!.objectRef!
    const selection = evidence.resolve(session, ref, selected)
    await scope.assertStructureCurrent(signal)
    schema.tables[0]!.columns[0]!.type = "TEXT"
    await assert.rejects(scope.assertStructureCurrent(signal), stale)
    const changed = await prepareSources(sources, selected, signal, selection.target)
    assert.throws(() => evidence.assertCurrent(changed, selection), stale)
    schema.preferences.revision++
    assert.throws(() => changed.assertScopeCurrent(), stale)
})

test("assistant choices bind the session, original order, labels, objects and current source scope", async () => {
    const schema = schemaFor("same")
    const entries = new Map([[id, schema], [other, schemaFor("same")]])
    const { sources, evidence } = fixture(entries)
    const selected = new Set(entries.keys())
    const scope = await prepareSources(sources, selected, signal)
    const rows = evidence.block(session, scope, "list_datasets", {}, "r1")!.rows
    const choices = rows.map(({ objectRef }, index) => ({ label: String(index + 1), ref: objectRef }))
    const signed = evidence.bindChoices(session, choices, scope, "请选择数据源")
    const unpack = (options = choices, selection = selected) => evidence.resolveChoices(session, signed, options, selection, scope)
    assert.equal(unpack().question, "请选择数据源")
    assert.deepEqual(unpack().options, [
        { label: "1", target: { sourceId: id, tableName: "same" } },
        { label: "2", target: { sourceId: other, tableName: "same" } },
    ])
    assert.throws(() => unpack(choices.toReversed()), stale)
    assert.throws(() => unpack(choices.slice(0, 1)), stale)
    assert.throws(() => unpack([{ ...choices[0]!, label: "new" }, choices[1]!]), stale)
    assert.throws(() => unpack(choices, new Set([id])), stale)
    assert.throws(() => evidence.resolveChoices("other", signed, choices, selected, scope), stale)
    const labels = [{ label: "仅解释" }]
    const labelsRef = evidence.bindChoices(session, labels, scope)
    const narrowed = await prepareSources(sources, new Set([id]), signal)
    assert.throws(() => evidence.resolveChoices(session, labelsRef, labels, selected, narrowed), stale)
    schema.preferences.revision++
    assert.throws(() => unpack(), stale)
})

test("evidence pages stop each stream independently and reject changed, malformed, expired or cross-session references", async (t) => {
    const schema = schemaFor("wide")
    const table = schema.tables[0]!
    for (let i = 1; i < 41; i++) table.columns.push({ name: "field" + i, type: "TEXT" })
    schema.preferences.access = fixtureAccess({ wide: table.columns.map(c => c.name) })
    schema.preferences.relations = Array.from({ length: 17 }, (_, index) => ({
        id: randomUUID(), fromTable: "wide", toTable: "wide", description: "link " + index,
        mappings: [{ from: "field" + (index + 1), to: "id" }],
    }))
    const { sources, reads, evidence } = fixture(new Map([[id, schema]]))
    const scope = await prepareSources(sources, new Set([id]), signal)
    const first = evidence.block(session, scope, "describe_dataset", { sourceId: id, tableName: "wide" }, "r1")!
    assert.equal(first.rows.length, 48)
    const reduced = evidence.block(session, scope, "describe_dataset", { sourceId: id, tableName: "wide" }, "r2",
        { columns: ["untrusted", "untrusted"], relations: ["untrusted"] })!
    assert.deepEqual(reduced.rows, [first.rows[0], first.rows[1], first.rows[40]])
    const more = await evidence.page(session, reduced.pageRef!, signal)
    assert.equal(more.rows[0]?.cells[0], "field2")
    assert.equal(more.rows[39]?.cells.at(-1), "link 1")
    const second = await evidence.page(session, first.pageRef!, signal)
    assert.equal(second.rows.length, 9)
    assert.equal(second.rows[0]?.cells[0], "field40")
    const last = await evidence.page(session, second.pageRef!, signal)
    assert.equal(last.rows.length, 1)
    assert.equal(last.rows[0]?.cells.at(-1), "link 16")
    assert.equal(last.pageRef, undefined)
    assert.equal(last.ref, first.ref)
    reads.length = 0
    await assert.rejects(evidence.page(session, first.pageRef + "x", signal), stale)
    await assert.rejects(evidence.page("wrong-session", first.pageRef!, signal), stale)
    await assert.rejects(evidence.page(session, first.objectRef!, signal), stale)
    assert.throws(() => evidence.resolve(session, first.pageRef!, new Set([other]), "page"), stale)
    const expired = Date.now() + 16 * 60_000
    t.mock.method(Date, "now", () => expired)
    await assert.rejects(evidence.page(session, first.pageRef!, signal), stale)
    assert.deepEqual(reads, [])
})

test("a chosen table stays isolated during expansion and paging, even when another source contains an identically named table", async () => {
    const schema = schemaFor("same")
    for (let i = 1; i < 60; i++) schema.tables[0]!.columns.push({ name: "field" + i, type: "TEXT" })
    schema.tables.push(...schemaFor("private").tables)
    schema.preferences.access = fixtureAccess({ same: schema.tables[0]!.columns.map(c => c.name) })
    const { sources, reads, evidence } = fixture(new Map([[id, schema], [other, schemaFor("same")]]))
    const selected = new Set([id, other])
    const target = { sourceId: id, tableName: "same" }
    const scope = await prepareSources(sources, selected, signal, target)
    const list = evidence.block(session, scope, "list_datasets", {}, "r1")!
    const page = await evidence.page(session, list.rows[0]!.pageRef!, signal)
    const last = await evidence.page(session, page.pageRef!, signal)
    assert.equal(last.rows.length, 20)
    assert.deepEqual(reads, [id, id, id])
    assert.ok(!JSON.stringify(last).includes("private"))
    const next = evidence.resolve(session, page.pageRef!, selected, "page")
    assert.deepEqual(next.target, target)
    assert.equal(next.page?.tool, "describe_dataset")
    schema.preferences.access = fixtureAccess({ same: ["id"] })
    schema.preferences.revision++
    await assert.rejects(evidence.page(session, page.pageRef!, signal), stale)
})

test("missing key or relation detail stays visible on evidence pages without forwarding adapter messages", async () => {
    for (const code of ["details_unavailable", "keys_unavailable", "keys_truncated", "keys_incomplete"]) {
        const schema = schemaFor("demo")
        schema.warnings.push({ code, message: "private adapter detail" })
        const { sources, evidence } = fixture(new Map([[id, schema]]))
        const scope = await prepareSources(sources, new Set([id]), signal)
        const catalog = evidence.block(session, scope, "list_datasets", {}, "r1")!
        const page = await evidence.page(session, catalog.rows[0]!.pageRef!, signal)
        const direct = evidence.block(session, scope, "describe_dataset", { sourceId: id, tableName: "demo" }, "r2")!
        for (const block of [catalog, page, direct]) {
            assert.match(block.warning ?? "", /主键.*不代表不存在/)
            assert.doesNotMatch(JSON.stringify(block), /private adapter/)
        }
    }
})

test("read-only evidence deadlines use the same timeout code as a model turn", async () => {
    const { sources } = fixture(new Map([[id, schemaFor("test")]]))
    const assistant = new WorkspaceAssistant(sources, () => { throw new Error("unexpected model request") })
    const timeout = AbortSignal.abort(new DOMException("expired", "TimeoutError"))
    await assert.rejects(assistant.evidencePage(session, "unused", timeout, () => true), { reason: "ai_timeout" })
})

test("same-name offline and empty sources remain distinguishable without entering the model warnings", async () => {
    const emptyId = randomUUID()
    const empty = schemaFor("hidden")
    empty.preferences.access = fixtureAccess({})
    const { sources, evidence } = fixture(new Map([[id, schemaFor("demo")], [emptyId, empty]]))
    sources.getPublic = (key) => ({ id: key, engine: "sqlite", name: "同名来源" })
    const scope = await prepareSources(sources, new Set([id, other, emptyId]), signal)
    const list = evidence.block(session, scope, "list_datasets", {}, "r1")!
    assert.ok(list.rows[0]?.cells[0]?.includes(id.slice(0, 8)))
    assert.ok(list.warning?.includes(other.slice(0, 8)) && list.warning.includes(emptyId.slice(0, 8)))
    assert.ok(!list.warning?.includes(id.slice(0, 8)))
    assert.ok(!JSON.stringify(scope.modelWarnings).includes("同名来源"))
    const target = await prepareSources(sources, new Set([id, other]), signal, { sourceId: id, tableName: "demo" })
    assert.deepEqual(target.warnings, [])
})
