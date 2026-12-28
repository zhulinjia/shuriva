// Explicitly authorized, paid acceptance. Build via pnpm server:build, then run
// node scripts/verify-workspace-delivery.mjs --confirm-paid --config-dir=.shuriva --scenario=all
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { isDeepStrictEqual, parseArgs } from "node:util"
import Database from "better-sqlite3"
import { createApplication } from "../dist-server/server/application.js"
import { AiSettingsStore, readConfiguration } from "../dist-server/server/ai/config-store.js"
import { selectConfig } from "../dist-server/server/ai/settings-policy.js"
import { DatasourceCatalog } from "../dist-server/server/datasources/catalog.js"
import { MetadataStore } from "../dist-server/server/datasources/metadata-store.js"
import { resolveQueryTable } from "../dist-server/server/datasources/query-binding.js"
import { smallFile } from "../dist-server/server/operations/backup-files.js"
import { readInstanceConfiguration } from "../dist-server/server/operations/read-instance.js"
import { SecretCodec } from "../dist-server/server/secrets.js"
import { storagePaths } from "../dist-server/server/storage-paths.js"
import { migrateStorage } from "../dist-server/server/storage-migrations.js"
import { assistantResponseSchema, assistantTurnSchema } from "../dist-server/shared/schemas/assistant-turn.js"
import { traceEventSchema, traceIssueSchema } from "../dist-server/shared/schemas/assistant-trace.js"
import { previewWorkspaceSchema } from "../dist-server/shared/schemas/workspace-requests.js"
import { temporaryDirectory } from "./temporary-databases.mjs"

const orders = "commerce_orders"
const instruction = "创建一个订单管理工作台，可以搜索订单号，按订单状态筛选，订单状态翻译成中文并用不同颜色区分。"
const manualTitle = "人工核对的订单明细"
const report = result => console.log(JSON.stringify(result))
let stage = "arguments"

function failure(error) {
    // Never print model text, SQL, rows, configuration, assertion operands or driver errors.
    const code = String(error.reason ?? error.code ?? "")
    const diagnostic = error instanceof TypeError ? "type" : error instanceof RangeError ? "range" :
        error?.name === "ZodError" ? "schema" : "verification_error"
    return { stage, reason: /^(?:ai_[a-z_]+|[A-Z_]{2,40})$/.test(code) ? code : diagnostic }
}

// Only the selected profile, source, metadata and exact status dictionary are copied.
// Reuse the local codec in memory so field binding fingerprints stay identical.
async function prepare(resources, options) {
    stage = "read configuration"
    const directory = options["config-dir"]
    const read = fn => readInstanceConfiguration(directory, fn)
    const { aiModel, profile, source, preferences, stamp } = read(storage => {
        const state = readConfiguration(storage)
        const services = Object.keys(state.profiles).filter(id => state.profiles[id].provider === "deepseek")
        const serviceId = options["service-id"] ?? (services.length === 1 ? services[0] : state.activeServiceId)
        assert.ok(services.includes(serviceId))
        const profile = state.profiles[serviceId]
        const aiModel = { provider: "deepseek", modelId: "deepseek-flash", serviceId, serviceRevision: profile.revision }
        assert.equal(new URL(selectConfig(state, aiModel).baseUrl).origin, "https://api.deepseek.com")
        stage = "identify order datasource"
        const catalog = new DatasourceCatalog(storage)
        const candidates = catalog.list().filter(s => s.engine === "mysql" &&
            (options["source-id"] ? s.id === options["source-id"] : s.name === "随播录"))
        assert.equal(candidates.length, 1)
        const { id } = candidates[0]
        const preferences = new MetadataStore(storage).read(id)
        const table = preferences.access.tables.find(t => t.name === orders)
        stage = "verify status value permission"
        assert.ok(table?.columns.some(c => c.name === "status" && c.allowAiValues))
        for (const t of preferences.access.tables) for (const c of t.columns) {
            if (t !== table || c.name !== "status") c.allowAiValues = false
        }
        return { aiModel, profile, source: catalog.requireSource(id), preferences, stamp: catalog.connectionStamp(id) }
    })
    stage = "prepare in-memory instance"
    const dataDir = temporaryDirectory(resources)
    const codec = new SecretCodec(smallFile(storagePaths(directory).keyPath, 32))
    const db = new Database(":memory:")
    resources.defer(() => db.close())
    db.pragma("foreign_keys = ON")
    migrateStorage(db, codec)
    const storage = { db, dataDir, open: codec.open.bind(codec), seal: codec.seal.bind(codec), fingerprint: codec.fingerprint.bind(codec) }
    new AiSettingsStore(storage).change(state => {
        state.activeServiceId = aiModel.serviceId
        state.profiles[aiModel.serviceId] = profile
    })
    new DatasourceCatalog(storage).insert(source)
    const { id, engine } = source
    const { revision } = new MetadataStore(storage).save(id, preferences)
    const app = createApplication(storage)
    resources.defer(() => app.close())
    const target = { id, engine, table: orders, field: "status", metadataRevision: revision }
    const dictionary = () => app.sources.readDictionary(target, AbortSignal.timeout(15000))
    stage = "read status dictionary"
    const { binding } = await dictionary()
    const key = "source-dictionary:" + id + ":" + binding
    const row = read(storage => storage.db.prepare("SELECT value FROM settings WHERE key = ?").get(key))
    if (row) db.prepare("INSERT INTO settings(key,value) VALUES (?,?)").run(key, row.value)
    const existing = await dictionary()
    const schema = await app.sources.describe(id)
    const orderTable = schema.tables.find(t => t.name === orders)
    assert.ok(orderTable?.columns.some(c => c.name === "id"))
    const check = () => read(storage => {
        const catalog = new DatasourceCatalog(storage)
        assert.equal(catalog.connectionStamp(id), stamp)
        assert.equal(catalog.getScope(id)?.revision, preferences.revision)
        assert.deepEqual(selectConfig(readConfiguration(storage), aiModel), app.settings.select(aiModel))
    })
    check()
    report({ ready: true, model: aiModel.modelId, dictionaryEntries: existing.entries.length, disabled: existing.disabled })
    return { app, id, aiModel, schema, check, dictionary }
}

function totals(requests) {
    const sum = key => requests.length && requests.every(event => Number.isSafeInteger(event[key]))
        ? requests.reduce((total, event) => total + event[key], 0) : null
    return { calls: requests.length, input: sum("inputTokens"), output: sum("outputTokens"), cacheRead: sum("cacheReadTokens"),
        noCache: sum("noCacheTokens"), bytes: sum("bytes"), elapsedMs: sum("elapsedMs") }
}

function summarize(events, usage) {
    const attempts = events.filter(e => e.kind === "model")
    const model = attempts.filter(e => e.bytes > 0)
    const reviews = model.filter(e => e.review || e.tool === "review_delivery")
    const proposals = model.filter(e => e.tool === "propose_workspace")
    const tools = events.filter(e => e.kind === "tool")
    const accepted = tools.filter(e => e.tool === "propose_workspace" && e.code === "ok")
    const decisions = events.filter(e => e.kind === "decision" && (e.issue || e.tool === "review_delivery" ||
        ["retry", "repair", "correction", "split"].includes(e.reason)))
    const rejected = tools.filter(e => e.code !== "ok").map(e => [e.tool, e.code])
    const interrupted = attempts.filter(e => ["invalid", "error"].includes(e.action)).length
    return {
        ...usage, model: totals(model), proposals: proposals.length, accepted: accepted.length, reviews: reviews.length,
        // Nested operations overlap. Preserve the event order, never sum tools, model and preflight as wall time.
        timeline: events.filter(e => ["model", "tool", "timing"].includes(e.kind)).map(e => {
            if (e.kind === "timing") return e
            const { kind, tool, elapsedMs } = e
            if (kind === "tool") return { kind, tool, elapsedMs, code: e.code, system: e.system }
            const { action, bytes, toolBytes, systemBytes, contextBytes, inputTokens, outputTokens,
                cacheReadTokens, cacheWriteTokens, noCacheTokens, reasoningTokens } = e
            return { kind, tool, action, elapsedMs, bytes, toolBytes, systemBytes, contextBytes,
                inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, noCacheTokens, reasoningTokens }
        }),
        reviewUsage: reviews.map(event => ({ ...event.review, action: event.action, ...totals([event]) })),
        sequence: model.map(e => e.tool ?? e.action), decisions, rejected, interrupted,
        firstProposal: proposals.length === 1 && accepted.length === 1 && usage?.repair === "none" && !rejected.length &&
            !model.some(e => e.correction || e.tool === "repair_proposal") && !interrupted,
        firstReview: reviews.length === 1 && reviews[0].action === "call" && reviews[0].tool === "review_delivery" &&
            reviews[0].review?.phase === "initial" && !decisions.some(e => e.tool === "review_delivery" && e.issue),
    }
}

function conversation({ app, id, check, aiModel }) {
    const session = randomUUID()
    const conversationId = randomUUID()
    let dialogueRef
    return async (result, text, document) => {
        stage = "check configuration"
        check()
        const requestId = randomUUID()
        const input = assistantTurnSchema.parse({ instruction: text, requestId, dialogueRef, conversationId, aiModel,
            datasourceIds: [id], surface: document ? "edit" : "create", events: document && ["manual_edit"],
            editor: document && { kind: "newDraft", document, localRevision: 1 } })
        const events = []
        let feedback, usage, blocks
        let denied = false
        result.probes = 0
        const execute = app.sources.execute
        // The assistant's only permitted value read is the server's bounded, one-column status inspection.
        app.sources.execute = function (query, mode, options) {
            if (query.datasourceId !== id || query.id !== "inspection" || query.table !== orders ||
                query.fields.length !== 1 || query.fields[0] !== "status" || mode !== "rows") {
                denied = true
                throw new Error("probe scope")
            }
            result.probes++
            return execute.call(this, query, mode, options)
        }
        stage = "generate"
        const started = performance.now()
        try {
            blocks = await app.assistant.turn(input, {
                session, assertCurrent: check, onDialogue(ref) { dialogueRef = ref }, onFeedback(value) { feedback = value },
                onUsage({ requests, repair }) { usage = { requests, repair } },
                record(event) {
                    const safe = event.kind === "decision" && event.issue !== undefined
                        ? { ...event, issue: traceIssueSchema.safeParse(event.issue).data } : event
                    events.push(traceEventSchema.parse(safe))
                },
            })
        } finally {
            result.turnMs = Math.round(performance.now() - started)
            app.sources.execute = execute
            Object.assign(result, summarize(events, usage), { denied })
        }
        assert.ok(!denied)
        stage = "verify response"
        const reply = assistantResponseSchema.parse({ blocks, requestId, traceId: randomUUID(), feedback, dialogueRef })
        const draft = reply.blocks.find(b => b.kind === "draft")
        const tasks = reply.feedback?.taskProgress
        const items = tasks?.items ?? []
        const completed = items.filter(i => i.status === "completed")
        result.blocks = reply.blocks.map(b => b.kind)
        result.restored = events.some(e => e.kind === "dialogue" && e.status === "restored")
        result.tasks = items.map(i => ({ status: i.status, proofs: i.evidence?.map(e => e.kind) }))
        result.complete = !!completed.length && completed.length === items.length && !tasks?.interrupted
        result.guidance = items.some(i => i.reason && i.suggestion && ["blocked", "alternative", "needs_input"].includes(i.status))
        result.evidenced = !!completed.length && completed.every(i => i.evidence?.length &&
            i.evidence.every(e => draft?.document.components.some(c => c.id === e.componentId)))
        assert.ok(draft && dialogueRef)
        return { document: draft.document, reuse: draft.reuse, evidence: completed.flatMap(i => i.evidence ?? []) }
    }
}

async function preview(env, result, document, component, params) {
    env.check()
    const input = previewWorkspaceSchema.parse({ document, componentId: component.id, params })
    const started = performance.now()
    try {
        return await env.app.workspaces.previewResult(input, { pageInfo: component.type === "table" })
    } finally {
        const duration = Math.round(performance.now() - started)
        if (result.firstPreviewMs === undefined) result.firstPreviewMs = duration
        else (result.additionalPreviewMs ??= []).push(duration)
    }
}

async function verifyOrders(env, { document, evidence }, result, mode) {
    stage = "order binding"
    const table = document.components.find(c => c.type === "table" && !c.layout?.hidden && !c.subview &&
        document.queries.some(q => q.id === c.queryId && q.datasourceId === env.id && q.table === orders))
    assert.ok(table)
    const query = document.queries.find(q => q.id === table.queryId)
    const { tables, preferences } = env.schema
    const { dataset } = resolveQueryTable(query, tables, "mysql", [], "", preferences.access)
    const origin = field => dataset.origins.get(field)?.field ?? field
    const output = name => query.fields.find(f => origin(f) === name && !table.columns?.some(c => c.field === f && c.hidden))
    const key = output("id")
    const state = output("status")
    const controls = [...table.controls ?? [], ...table.pageFilters ?? []]
    const search = controls.find(c => origin(c.field) === "id")
    const status = controls.find(c => origin(c.field) === "status")
    result.bindings = { number: !!key, state: !!state, search: search?.operator, filter: status?.operator }
    assert.ok(key && state && search && status && status.id !== search.id)
    const proofs = evidence.filter(e => e.componentId === table.id)
    const controlProof = control => proofs.some(e => e.kind === "control" && e.field === control.field &&
        e.controlId === control.id && e.operator === control.operator && !e.removed &&
        e.scope === (table.controls?.includes(control) ? "component" : "page"))
    result.matched = {
        search: controlProof(search), filter: controlProof(status),
        translation: proofs.some(e => e.kind === "dictionary" && e.field === state && !e.removed),
        color: proofs.some(e => e.kind === "color" && e.field === state && !e.removed),
    }
    if (mode === "edit") result.removalProof = proofs.some(e => e.kind === "color" && e.field === state && e.removed)

    stage = "preview"
    const read = values => preview(env, result, document, table, { controls: values, table: { pageSize: 200 } })
    const first = await read({})
    const rows = first.rows
    const states = [...new Set(rows.map(r => r[state]).filter(v => v != null))]
    result.rows = rows.length
    result.states = states.length
    assert.ok(rows.length && !first.hasMore && states.length >= 2)
    const row = rows.find(r => typeof r[key] === "string" && r[key].length > 8 && r[state] != null)
    assert.ok(row)
    const full = row[key]
    const fragment = full.slice(1, 8)
    const subset = rows.filter(r => String(r[key]).includes(fragment))
    const signatures = records => records.map(r => JSON.stringify([r[key], r[state]])).sort()
    async function matches(values, expected) {
        const response = await read(values)
        return !response.hasMore && isDeepStrictEqual(signatures(response.rows), signatures(expected))
    }
    stage = "exercise filters"
    const exact = { [search.id]: full }
    const tests = result.filters = {}
    tests.full = await matches(exact, [row])
    tests.partial = await matches({ [search.id]: fragment }, subset)
    tests.status = true
    for (const value of states) {
        const correct = await matches({ [status.id]: String(value) }, rows.filter(r => r[state] === value))
        if (!correct) tests.status = false
    }
    tests.combined = await matches({ ...exact, [status.id]: String(row[state]) }, [row])
    tests.conflict = await matches({ ...exact, [status.id]: String(states.find(v => v !== row[state])) }, [])
    tests.clear = await matches({}, rows)
    result.functional = status.operator === "eq" && Object.values(tests).every(Boolean)
    if (mode === "partial" || mode === "resume") return { table }

    stage = "verify translation and color"
    const column = table.columns?.find(c => c.field === state)
    const options = first.filterOptions?.find(o => o.field === status.field)?.values ?? []
    const expected = new Set([...states.map(String), ...options])
    const entries = column?.dictionary ?? []
    const keyed = new Map(entries.map(e => [String(e.value), e]))
    const mapped = [...expected].map(v => keyed.get(v))
    const labels = mapped.map(e => e?.label)
    const colors = mapped.map(e => e?.color)
    const started = performance.now()
    const saved = await env.dictionary()
    result.dictionaryCheckMs = Math.round(performance.now() - started)
    result.display = {
        choices: options.length, entries: entries.length,
        chinese: labels.every(label => label && /\p{Script=Han}/u.test(label)) && new Set(labels).size === expected.size,
        colored: colors.every(Boolean) && new Set(colors).size === expected.size,
        uncolored: !column?.rules?.length && entries.every(e => !e.color),
        dictionaryEntries: saved.entries.length,
        dictionaryMatch: mapped.every(e => e && saved.entries.some(s => s.value === e.value && s.label === e.label &&
            (mode === "edit" || s.color === e.color))),
    }
    const mapping = [...expected].sort().map(key => {
        const entry = keyed.get(key)
        return [key, entry?.label, entry?.color]
    })
    return { table, mapping }
}

async function exercise(env, scenario, rounds) {
    let failed = false, reference
    let created = 0, passed = 0
    async function sample(name, run) {
        const result = { sample: name }
        const start = performance.now()
        let value
        try { value = await run(result) }
        catch (error) { result.failure = failure(error) }
        result.elapsedMs = Math.round(performance.now() - start)
        if (!result.passed) failed = true
        report(result)
        return value
    }
    const create = name => sample(name, async result => {
        const turn = conversation(env)
        const draft = await turn(result, instruction)
        const { table, mapping } = await verifyOrders(env, draft, result, "create")
        if (result.display.chinese && result.display.colored) reference ??= mapping
        result.consistent = isDeepStrictEqual(reference, mapping)
        result.delivered = result.complete && result.evidenced && result.functional && result.display.chinese &&
            result.display.colored && result.display.dictionaryMatch && result.consistent && Object.values(result.matched).every(Boolean)
        result.passed = result.delivered && result.firstProposal && result.firstReview
        if (result.delivered) created++
        if (result.passed) passed++
        return { turn, draft, table, mapping }
    })
    let latest
    if (["orders", "all"].includes(scenario)) {
        for (let index = 1; index <= rounds; index++) latest = await create("orders-" + index)
        report({ rounds, delivered: created, firstPass: passed })
    }
    function manual({ draft, table }) {
        const document = structuredClone(draft.document)
        document.components.find(c => c.id === table.id).title = manualTitle
        return document
    }
    if (["edit", "all"].includes(scenario)) {
        latest ??= await create("before-edit")
        if (latest) await sample("edit", async result => {
            const draft = await latest.turn(result, "我改主意了。去掉订单状态的所有颜色，保留状态中文翻译、订单号搜索和状态筛选，其他内容和我的手动修改保持不变。", manual(latest))
            const { table, mapping } = await verifyOrders(env, draft, result, "edit")
            result.retained = table.id === latest.table.id && table.title === manualTitle
            const labels = rows => rows.map(([value, label]) => [value, label])
            result.sameLabels = isDeepStrictEqual(labels(mapping), labels(latest.mapping))
            // Either the removed color fact or the surviving uncolored dictionary can prove this edit.
            result.passed = result.restored && result.retained && result.sameLabels && result.display.chinese &&
                result.display.uncolored && result.functional && result.complete && result.evidenced &&
                !result.matched.color && (result.removalProof || result.matched.translation)
        })
    }
    if (["continue", "all"].includes(scenario)) {
        const turn = conversation(env)
        const initial = await sample("partial", async result => {
            const draft = await turn(result, "创建一个订单管理工作台，可以搜索订单号，按订单状态筛选。再加一张按我司内部重点订单口径统计的重点订单数指标卡。我还没有提供这个口径，不要自行假设，请先交付能完成的部分。")
            const { table } = await verifyOrders(env, draft, result, "partial")
            result.passed = result.functional && result.evidenced && result.guidance && !result.complete &&
                !draft.document.components.some(c => c.type === "metric" || c.type === "count")
            return { draft, table }
        })
        if (initial) await sample("resume", async result => {
            const before = manual(initial)
            const draft = await turn(result, "口径补充好了，现阶段所有订单都算重点订单，不限日期和状态，每笔记一次。请继续完成上次剩下的需求，保留现有列表和我的手动修改。", before)
            const { table } = await verifyOrders(env, draft, result, "resume")
            result.retained = table.id === initial.table.id && table.title === manualTitle
            stage = "verify new metric"
            const metric = draft.document.components.find(c => (c.type === "metric" || c.type === "count") && !c.layout?.hidden &&
                !before.components.some(prior => prior.id === c.id))
            assert.ok(metric)
            const { rows } = await preview(env, result, draft.document, metric)
            result.metricMatches = rows.length === 1 && Number(rows[0][metric.type === "count" ? "count" : metric.field]) === result.rows
            result.metricProof = draft.evidence.some(e => e.componentId === metric.id && !e.removed && e.kind === metric.type &&
                (e.kind === "count" || e.field === metric.field))
            result.passed = result.restored && result.retained && result.metricMatches && result.metricProof &&
                result.functional && result.complete && result.evidenced
        })
    }
    if (["shortcuts", "all"].includes(scenario)) {
        latest ??= await create("before-shortcuts")
        if (latest) {
            const original = manual(latest)
            const title = "订单核对明细"
            const direct = result => !result.reviews && result.repair === "none" && !result.rejected.length
            await sample("rename", async result => {
                const draft = await conversation(env)(result, "只把表格“人工核对的订单明细”标题改成“订单核对明细”。", original)
                const expected = structuredClone(original)
                expected.components.find(c => c.id === latest.table.id).title = title
                result.unchangedElsewhere = isDeepStrictEqual(expected, draft.document)
                result.passed = direct(result) && result.unchangedElsewhere
            })
            const copied = await sample("copy", async result => {
                const draft = await conversation(env)(result, "复制一份表格“人工核对的订单明细”，保留原表。", original)
                const copy = draft.document.components.find(c => c.id === draft.reuse?.targetId)
                result.noNewWrites = copy?.type === "table" && !copy.form
                result.independent = draft.reuse?.kind === "copy" && draft.reuse.sourceId === latest.table.id &&
                    copy?.queryId !== latest.table.queryId && draft.document.components.length === original.components.length + 1
                result.passed = direct(result) && result.noNewWrites && result.independent
                return result.passed ? draft : undefined
            })
            if (copied) await sample("move", async result => {
                const draft = await conversation(env)(result, "将刚才复制出的副本移动到原表格前面，其他设置保持不变。", copied.document)
                const before = copied.document.components
                const after = draft.document.components
                result.moved = after.findIndex(c => c.id === copied.reuse.targetId) < after.findIndex(c => c.id === latest.table.id)
                result.retained = before.length === after.length && before.every(c => after.some(a => isDeepStrictEqual(a, c))) &&
                    isDeepStrictEqual(draft.document.queries, copied.document.queries)
                result.passed = direct(result) && result.moved && result.retained
            })
        }
    }
    if (failed) process.exitCode = 1
}

async function main() {
    const { values } = parseArgs({ options: {
        "confirm-paid": { type: "boolean" }, "config-dir": { type: "string" },
        "service-id": { type: "string" }, "source-id": { type: "string" },
        scenario: { type: "string", default: "orders" }, rounds: { type: "string", default: "5" },
    } })
    const rounds = Number(values.rounds)
    assert.ok(values["confirm-paid"] && values["config-dir"])
    assert.ok(["orders", "edit", "continue", "shortcuts", "all"].includes(values.scenario))
    assert.ok(Number.isInteger(rounds) && rounds >= 1 && rounds <= 5)
    await using resources = new AsyncDisposableStack()
    const env = await prepare(resources, values)
    await exercise(env, values.scenario, rounds)
}

main().catch(error => {
    report({ failure: failure(error) })
    process.exitCode = 1
})
