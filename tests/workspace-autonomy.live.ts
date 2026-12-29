// Offline by default. --live --case=cards,time --max-requests=20 uses only the configured
// official DeepSeek Flash profile. The app, SQLite data, dialogues and budget are disposable.
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"
import Database from "better-sqlite3"
import { parse } from "csv-parse/sync"
import { readAssistantLimits } from "../server/ai/assistant-limits.js"
import { readConfiguration } from "../server/ai/config-store.js"
import { ModelPolicy } from "../server/ai/model-policy.js"
import { ConfiguredWorkspaceModel } from "../server/ai/provider.js"
import { WorkspaceAssistant } from "../server/ai/service.js"
import { selectConfig } from "../server/ai/settings-policy.js"
import { createApplication, type Application } from "../server/application.js"
import { modelLimits } from "../server/config/model-limits.js"
import { ServiceError } from "../server/errors.js"
import { readInstanceConfiguration } from "../server/operations/read-instance.js"
import { createStorage, type Storage } from "../server/storage.js"
import { executeWorkspaceComponent } from "../server/workspaces/runtime.js"
import { assertOrdinaryTransformWrite } from "../server/workspaces/transform-policy.js"
import { assistantTurnSchema } from "../shared/schemas/assistant-turn.js"
import { tryProposal } from "./fixtures/transform-host.mjs"
import type { TransformCandidate } from "../shared/schemas/transform-edit.js"
import type { TransformProposal } from "../shared/schemas/transform-access.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../shared/schemas/workspace.js"
import { assistantInput, fixtureAccess } from "./fixtures/assistant-input.js"
import { nativeQuery } from "./fixtures/native-query.js"

const prompts = {
    cards: ["诊断上报总数 增加今日统计、昨日统计"],
    time: ["接收时间统一转换成北京时间显示，精确到秒，末尾加一个空格，再显示“北京时间”这四个字。", "不要显示北京时间这几个字"],
    translate: ["把上报原因字段值转换为中文"],
    sql: ["保留明细已有字段，再新增一列“来源分类”。上报来源为 extension 的显示“扩展端”，其余包括空值都显示“其他端”。该列需要进入查询结果和导出。"],
    script: ["把客户端版本显示得更直观一点。上报来源是 extension 时前面加“扩展端”，否则加“其他端”。三段数字版本的前两段各补齐到两位，最后一段补齐到三位。比如 extension 的 2.0.7 显示成“扩展端 · 02.00 · 修订007”。格式异常保留原文，空值留空。只影响画面，不要改变查询、排序和导出。"],
    switch: ["只允许用这一个版本列的内置日期时间格式，不改查询、不用脚本。把客户端版本显示成“同一行上报来源 / 版本号”。",
        "撤销刚才只能用日期时间格式的限制。效果不变，你自己选可行方案，原来的查询和导出保持不变。"],
}
type Scenario = keyof typeof prompts
const fields = ["id", "received_at", "source", "client_version", "reason", "stage"]
const labels = ["记录ID", "接收时间", "上报来源", "客户端版本", "上报原因", "录制阶段"]
const table = "recording_diagnostics"
const modelId = "deepseek-flash"
const origin = "https://api.deepseek.com"
const output = (value: object) => process.stdout.write(JSON.stringify(value) + "\n")

async function fixture(directory: string, { sources }: Application) {
    const path = join(directory, "synthetic.sqlite")
    const db = new Database(path)
    try {
        db.exec(`CREATE TABLE recording_diagnostics (
            id INTEGER PRIMARY KEY, received_at DATETIME NOT NULL, source TEXT,
            client_version TEXT, reason TEXT NOT NULL, stage TEXT NOT NULL);
            INSERT INTO recording_diagnostics VALUES
            (1, date('now') || 'T00:00:00Z', 'extension', '2.0.7', 'playback-change', 'source-changed'),
            (2, date('now') || 'T00:00:00Z', 'app', '2.0.6', 'network-timeout', 'retry'),
            (3, date('now','-1 day') || 'T12:00:00Z', 'extension', 'beta', 'user-stop', 'stop'),
            (4, '2020-02-01T18:04:20.282Z', NULL, NULL, 'network-timeout', 'retry'),
            (5, '2020-03-03T03:05:00Z', 'extension', '2.0.6', 'playback-change', 'source-changed');`)
    } finally { db.close() }
    const { id } = await sources.create({ name: "合成诊断数据", engine: "sqlite", config: { path } })
    const access = fixtureAccess({ [table]: fields })
    for (const column of access.tables[0]!.columns) {
        column.permissionOrigin = "user"
        column.allowAiValues = column.name === "reason"
    }
    const columns = fields.map((field, index) => ({ field, label: labels[index]! }))
    await sources.updateMetadata(id, {
        revision: 0, access, relations: [], tables: [{
            name: table, description: "每次上报一条记录。接收时间按 UTC 存储，统计日期默认按 UTC 自然日。",
            columns: columns.map(({ field, label }) => ({ name: field, description: label })),
        }],
    })
    const query = nativeQuery(id, "SELECT " + fields.join(", ") + " FROM " + table, table, fields)
    const document = workspaceDocumentSchema.parse({
        version: 2, title: "录制诊断上报记录", queries: [query],
        components: [
            { id: "total", type: "count", queryId: query.id, title: "诊断上报总数" },
            { id: "detail", type: "table", queryId: query.id, title: "诊断上报明细", columns },
        ],
    })
    return { id, document }
}

function target(directory: string) {
    const load = () => readInstanceConfiguration(directory, readConfiguration)
    const state = load()
    const services = Object.keys(state.profiles).filter(key => state.profiles[key]?.provider === "deepseek")
    const serviceId = services.length === 1 ? services[0] : state.activeServiceId
    assert.ok(serviceId && services.includes(serviceId))
    const selection = { serviceId, modelId, provider: "deepseek" as const, serviceRevision: state.profiles[serviceId]!.revision }
    const config = selectConfig(state, selection)
    assert.equal(new URL(config.baseUrl).origin, origin)
    return {
        config, selection,
        assertCurrent() {
            const current = selectConfig(load(), selection)
            if (current.baseUrl !== config.baseUrl || current.apiKey !== config.apiKey) throw new Error()
        },
    }
}

function runPolicy(storage: Storage, cap: number) {
    const limits = modelLimits(process.env)
    assert.ok(!limits.allowedOrigins || limits.allowedOrigins.some(item => new URL(item).origin === origin))
    // A run spanning midnight must not reset the request ceiling.
    const start = new Date()
    return new ModelPolicy(storage.db, {
        ...limits, allowedOrigins: [origin], dailyRequests: Math.min(cap, limits.dailyRequests ?? cap),
    }, () => start)
}

function readDetail(document: WorkspaceDocument) {
    const detail = document.components.find(c => c.type === "table")
    assert.ok(detail)
    const query = document.queries.find(q => q.id === detail.queryId)
    assert.ok(query && fields.every(field => query.fields.includes(field)))
    return { detail, query }
}

async function verify(app: Application, document: WorkspaceDocument, scenario?: Scenario,
    saved?: { id: string; revision: number }) {
    const read = (id: string) => executeWorkspaceComponent(app.sources, document, id)
    const { detail, query } = readDetail(document)
    const rows = await read(detail.id)
    assert.deepEqual(rows.map(row => Number(row.id)).sort(), [1, 2, 3, 4, 5])
    const counts = []
    for (const c of document.components) {
        if (c.type !== "count" && c.type !== "metric") continue
        const row = (await read(c.id))[0]
        const count = Number(row?.[c.type === "metric" ? c.field : "count"])
        if (scenario === "cards" && /今[日天]/.test(c.title)) assert.equal(count, 2)
        if (scenario === "cards" && /昨[日天]/.test(c.title)) assert.equal(count, 1)
        counts.push(count)
    }
    assert.deepEqual(counts.sort(), scenario === "cards" ? [1, 2, 5] : [5])
    if (scenario === "sql") {
        const field = query.fields.find(field => !fields.includes(field) &&
            rows.every(row => row[field] === (row.source === "extension" ? "扩展端" : "其他端")))
        assert.ok(field && saved)
        const actor = { session: randomUUID(), signal: new AbortController().signal, assertCurrent() {} }
        const request = { revision: saved.revision, componentId: detail.id }
        const { token } = await app.tableExports.options(saved.id, request, actor)
        const bytes = await app.tableExports.download(saved.id,
            { ...request, token, fields: ["id", field], format: "csv", scope: "all" }, actor)
        const [, ...values] = parse(bytes, { bom: true }) as string[][]
        assert.deepEqual(values.sort(), rows.map(row => [String(row.id), row[field]]).sort())
        return { counts, rows: rows.length, exported: values.length }
    }
    return { counts, rows: rows.length }
}

// Hand-built positive controls exercise the same save, readback and result checks without a model.
async function offline(app: Application, original: WorkspaceDocument) {
    const session = randomUUID()
    let current = await app.workspaces.create(original)
    for (const [scenario, index] of [["cards", 0], ["time", 0], ["time", 1], ["translate", 0], ["sql", 0]] as const) {
        if (scenario === "time" || scenario === "translate") {
            if (!index) current = await app.workspaces.create(original)
            const candidate: TransformCandidate = {
                componentId: "detail", spec: { version: 1, kind: "browser-js", target: scenario === "time" ? "received_at" : "reason",
                    scope: "value", output: "text" },
                source: scenario === "time"
                    ? 'v => new Date(Date.parse(v) + 28800000).toISOString().slice(0, 19).replace("T", " ") + ' + JSON.stringify(index ? "" : " 北京时间")
                    : 'v => ({"playback-change":"播放变化", "network-timeout":"网络超时", "user-stop":"用户停止"})[v]',
            }
            const { id, revision, document } = current
            const proposal = app.transformTickets.issue({ session, candidate,
                editor: { kind: "saved", workspaceId: id, revision, document, localRevision: 0 },
                assertCurrent() { app.workspaces.assertRevision(id, revision) },
                repair: async () => assert.fail("offline controls cannot call a model"),
            })
            const result = await checkTrial(app, session, current, proposal, scenario, index)
            assert.equal(result, "matched")
            current = app.workspaces.requireWorkspace(current.id)
            output({ offlineControl: scenario, step: index + 1, trial: result })
            continue
        }
        if (scenario === "sql") current = await app.workspaces.create(original)
        const next = structuredClone(original)
        const { detail, query } = readDetail(next)
        if (scenario === "cards") {
            const midnight = Date.parse(new Date().toISOString().slice(0, 10))
            for (const [offset, title] of ["今日", "昨日"].entries()) {
                const from = new Date(midnight - offset * 86_400_000).toISOString().slice(0, 10)
                const to = new Date(midnight + (1 - offset) * 86_400_000).toISOString().slice(0, 10)
                next.components.push({ type: "count", id: "period" + offset, title, queryId: query.id, filters: [
                    { field: "received_at", operator: "gte", value: from }, { field: "received_at", operator: "lt", value: to },
                ] })
            }
        } else {
            query.sql = "SELECT " + fields.join(", ") + ", CASE WHEN source = :ext THEN :a ELSE :b END AS category FROM " + table
            query.parameters = { ext: "extension", a: "扩展端", b: "其他端" }
            query.fields.push("category")
            detail.columns!.push({ field: "category", label: "来源分类" })
        }
        await app.workspaces.update(current.id, current.revision, workspaceDocumentSchema.parse(next))
        current = app.workspaces.requireWorkspace(current.id)
        output({ offlineControl: scenario, step: index + 1, observed: await verify(app, current.document, scenario, current) })
    }
}

// Confirm only a successful trial in the disposable fixture so follow-up turns
// operate on the saved binding. Never return the source or display values to a model.
async function checkTrial(app: Application, session: string, saved: { id: string; revision: number; document: WorkspaceDocument },
    proposal: { candidate: TransformCandidate; ref: string }, scenario: Scenario, index: number) {
    const { candidate, ref } = proposal
    const { detail, query } = readDetail(saved.document)
    const { id, revision } = saved
    const actor = { session, assertCurrent() { app.workspaces.assertRevision(id, revision) } }
    const reader = app.transforms.reader({ kind: "saved", baseline: { id, revision } }, actor)
    assert.ok(reader && candidate.componentId === detail.id && candidate.spec.output === "text")
    const { rows } = await app.workspaces.queryResult(id, revision, detail.id, undefined,
        { transformProtocol: true, pageInfo: true, capture: reader.capture })
    const read = reader.issue(rows)?.transformRead
    assert.ok(read)
    const grant = app.transforms.trial({ ...candidate, proposalRef: ref, read, confirmed: true }, actor)
    const samples = rows.filter(row => scenario === "time" ? row.id === 4 : scenario === "switch" ? row.id === 1 : true)
    assert.equal(candidate.spec.target, scenario === "time" ? "received_at" : scenario === "translate" ? "reason" : "client_version")
    assert.equal(samples.length, scenario === "script" || scenario === "translate" ? 5 : 1)
    const expected = samples.map(row => {
        if (scenario === "translate") return []
        if (scenario === "time") return ["2020-02-02 02:04:20" + (index ? "" : " 北京时间")]
        if (scenario === "switch") return ["extension / 2.0.7", "extension/2.0.7"]
        if (row.client_version === null) return ["", null]
        if (row.client_version === "beta") return ["beta"]
        const origin = row.source === "extension" ? "扩展端" : "其他端"
        assert.ok(row.client_version === "2.0.7" || row.client_version === "2.0.6")
        const revision = row.client_version === "2.0.7" ? "007" : "006"
        return [origin + " · 02.00 · 修订" + revision]
    })
    const matched = await tryProposal({ component: detail, query, candidate, rows: samples, fields: grant.fields, expected,
        dictionary: grant.dictionary, translationKeys: scenario === "translate" ? samples.map(row => String(row.reason)) : undefined })
    actor.assertCurrent()
    if (matched === "matched") {
        const priorDigest = detail.transforms?.find(b => b.target === candidate.spec.target)?.digest ?? null
        await app.workspaces.update(id, revision, saved.document, undefined, true,
            [{ ...candidate, action: "apply", confirmed: true, trial: grant.trial, priorDigest }], actor)
        const updated = app.workspaces.requireWorkspace(id)
        assert.equal(updated.revision, revision + 1)
        assert.deepEqual(updated.document.queries, saved.document.queries)
        assert.ok(readDetail(updated.document).detail.transforms?.some(b => b.digest === grant.digest))
    }
    return matched
}

async function live(app: Application, data: Awaited<ReturnType<typeof fixture>>, selected: Scenario[],
    policy: ModelPolicy, profile: ReturnType<typeof target>) {
    const model = new ConfiguredWorkspaceModel(profile.config, undefined, undefined, policy)
    const { workspaces, memory, catalog, transformTickets } = app
    const assistant = new WorkspaceAssistant(app.sources, () => model, {
        memory, catalog, transformTickets, limits: readAssistantLimits(),
        assertSavedEditor(editor, negotiated) {
            workspaces.assertRevision(editor.workspaceId, editor.revision)
            const prior = workspaces.requireWorkspace(editor.workspaceId)
            assertOrdinaryTransformWrite(prior.document, editor.document, negotiated)
            return prior.document
        },
        assertTransformRevision(workspace) { if (workspace) workspaces.assertRevision(workspace.id, workspace.revision) },
        assertVersions({ editor }) {
            if (editor?.kind === "saved") workspaces.assertRevision(editor.workspaceId, editor.revision)
            profile.assertCurrent()
        },
    })
    for (const scenario of selected) {
        let saved = await workspaces.create(data.document)
        const session = randomUUID(), conversationId = randomUUID()
        let dialogueRef: string | undefined
        for (const [index, instruction] of prompts[scenario].entries()) {
            const { id: workspaceId, document, revision } = saved
            const input = assistantTurnSchema.parse({
                ...assistantInput({ current: document, datasourceIds: [data.id], instruction }, profile.selection),
                conversationId, dialogueRef, editor: { kind: "saved", workspaceId, revision, document, localRevision: 0 },
            })
            const tools: string[] = [], rejected: string[] = [], decisions: string[] = []
            const proposals: TransformProposal[] = []
            const report = { scenario, step: index + 1, tools, rejected, decisions }
            const start = performance.now(), startRequests = policy.snapshot().requests
            let phase = "turn"
            let passed = false
            const result: Record<string, unknown> = {}
            try {
                const blocks = await assistant.turn(input, {
                    session, assertCurrent: profile.assertCurrent, transformProtocol: true,
                    record(event) {
                        if (event.kind === "decision") decisions.push([event.reason, event.issue, event.goal, event.requirements, event.cached && "cache"].filter(Boolean).join("/"))
                        if (event.kind === "model" && event.review) decisions.push("review/" + event.action)
                        if (event.kind === "rejection" && event.rule) decisions.push("reject/" + event.rule)
                    },
                    onFeedback(feedback) {
                        result.review = !!feedback.reviewEdit
                        result.status = feedback.taskProgress?.items.map(it => it.status)
                    },
                    onDialogue(ref) { dialogueRef = ref },
                    onProposal(proposal) { proposals.push(proposal) },
                    onToolEvent({ tool, code }) { tools.push(tool + "/" + code) },
                    onUsage({ bytes, repair }) { result.bytes = bytes; result.repair = repair },
                    onDraftRejected(issues) { rejected.push(...issues.map(issue => issue.code)) },
                })
                const draft = blocks.find(block => block.kind === "draft")
                result.kinds = blocks.map(b => b.kind)
                result.proposals = proposals.length
                result.modelExplanation = blocks.some(b => (b.kind === "text" || b.kind === "question") && b.modelText && b.text.trim())
                phase = "delivery"
                if (scenario === "script" || scenario === "switch" || scenario === "time" || scenario === "translate") {
                    assert.ok(!draft)
                    if (scenario === "switch" && index === 0) {
                        assert.ok(!proposals.length && result.modelExplanation)
                    } else {
                        assert.equal(proposals.length, 1)
                        phase = "browser-trial"
                        assert.ok(!proposals[0]!.additional?.length)
                        result.trial = await checkTrial(app, session, saved, proposals[0]!, scenario, index)
                        assert.equal(result.trial, "matched")
                    }
                    saved = workspaces.requireWorkspace(workspaceId)
                    if (!proposals.length) assert.equal(saved.revision, revision)
                } else {
                    assert.ok(!proposals.length && draft?.mode === "edit")
                    // The harness explicitly accepts the synthetic preview before measuring persisted effects.
                    result.save = result.review ? "preview-confirmed-by-test" : "synthetic-save"
                    phase = "save"
                    await workspaces.update(workspaceId, revision, draft.document, undefined, true)
                    saved = workspaces.requireWorkspace(workspaceId)
                    assert.equal(saved.revision, revision + 1)
                    phase = "results"
                    result.observed = await verify(app, saved.document, scenario, saved)
                    result.sqlChanged = readDetail(document).query.sql !== readDetail(saved.document).query.sql
                }
                if (index + 1 < prompts[scenario].length) assert.ok(dialogueRef)
                passed = true
            } catch (error) {
                process.exitCode = 1
                result.failure = phase
                if (!(error instanceof assert.AssertionError)) throw error
            } finally {
                output({ ...report, ...result, passed, requests: policy.snapshot().requests - startRequests,
                    elapsedMs: Math.round(performance.now() - start) })
            }
            if (!passed) break
        }
    }
}

async function main() {
    const { values } = parseArgs({ options: {
        live: { type: "boolean" }, case: { type: "string" },
        "config-dir": { type: "string", default: ".shuriva" }, "max-requests": { type: "string", default: "30" },
    } })
    const cap = Number(values["max-requests"])
    const selected = (values.case?.split(",") ?? Object.keys(prompts)) as Scenario[]
    assert.ok(Number.isSafeInteger(cap) && cap >= 1 && new Set(selected).size === selected.length)
    assert.ok(selected.every(key => Object.hasOwn(prompts, key)))
    process.env.SHURIVA_BROWSER_TRANSFORMS ??= "1"
    process.env.SHURIVA_BROWSER_TRANSFORMS_AI ??= "1"
    const directory = mkdtempSync(join(tmpdir(), "shuriva-autonomy-"))
    try {
        const storage = createStorage(join(directory, "app"))
        try {
            const app = createApplication(storage)
            try {
                const data = await fixture(directory, app)
                const policy = runPolicy(storage, cap)
                const baseline = await app.workspaces.create(data.document)
                output({ baseline: await verify(app, baseline.document), scriptProposals: app.transformTickets.available,
                    selected, mode: values.live ? "live" : "offline", ...policy.snapshot() })
                if (!values.live) {
                    await offline(app, data.document)
                    output(policy.snapshot())
                    return
                }
                if (selected.some(scenario => scenario !== "cards" && scenario !== "sql")) assert.ok(app.transformTickets.available)
                const profile = target(values["config-dir"])
                try { await live(app, data, selected, policy, profile) }
                finally { output({ modelId, ...policy.snapshot() }) }
            } finally { await app.close() }
        } finally { storage.close() }
    } finally { rmSync(directory, { recursive: true, force: true, maxRetries: 3 }) }
}

main().catch((error: unknown) => {
    const location = error instanceof Error ? error.stack?.match(/workspace-autonomy\.live\.ts:\d+/)?.[0] : undefined
    output({ stopped: error instanceof ServiceError ? error.reason ?? error.code : "check_failed", location })
    process.exitCode = 1
})
