import { checkExample, ScriptCheckError } from "@/app/community/workspaces/runtime/transforms/trial"
import { projectTransform } from "@/app/community/workspaces/runtime/transforms/project"
import { displayTransform } from "@/app/community/workspaces/runtime/transforms/display"
import { cellContent, decisionAt, tableDecisions } from "@/components/workspace-blocks/table/cells/display-page"
import type { TransformDisplay } from "@/components/workspace-blocks/shared/types"
import type { SandboxJob, SandboxReply } from "@/app/community/workspaces/runtime/transforms/protocol"
import {
    foreground, privateKey, runtimeVersion, transformScheduler, watchRuntime,
} from "@/app/community/workspaces/runtime/transforms/runtime"
import { browserSession } from "@/services/api/session-lifecycle"
import { queryOperation } from "@shared/schemas/workspace-query"
import type { TransformBinding, TransformSpec } from "@shared/schemas/browser-transform"
import type { WorkspaceQuery } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import type { TrialData } from "./transform-host.mjs"
import { hundredthDisplay } from "./transform-example"

const scheduler = transformScheduler()
const key = (component: string, version = "a") => privateKey("test-workspace", component, version.repeat(43))
const single: SandboxJob = {
    source: "function transform(v) { return v }", scope: "value", output: "text",
    inputs: [{ label: "local-input-sentinel" }], checkOnly: false,
}
const spinning = { ...single, source: "function transform(v) { while (true) {} }" }
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function assert(test: unknown, label: string): asserts test {
    if (!test) throw Error(label)
}

function equal(actual: unknown, expected: unknown, label: string) {
    assert(JSON.stringify(actual) === JSON.stringify(expected), label)
}

function failure(result: SandboxReply, code: Extract<SandboxReply, { ok: false }>["code"], label: string) {
    assert(!result.ok && result.code === code, label + ": " + (result.ok ? "unexpected success" : result.code))
}

function success(result: SandboxReply, value = "local-input-sentinel") {
    assert(result.ok, result.ok ? "success" : "unexpected " + result.code)
    equal(result.values, [value], "stale result or wrong component")
}

function run(target: string, job = single, options: { signal?: AbortSignal; explicit?: boolean; batch?: string } = {}) {
    return scheduler.run(job, { key: target, signal: new AbortController().signal, batch: crypto.randomUUID(), ...options })
}

async function projection() {
    const query: WorkspaceQuery = {
        id: "q", table: "t", datasourceId: crypto.randomUUID(), fields: ["id", "label", "alias"],
        operation: queryOperation, sql: "SELECT id, label, alias FROM t",
        limit: 50, offset: 0, filters: [],
    }
    const spec: TransformSpec = {
        version: 1, kind: "browser-js", target: "label", scope: "page", output: "text",
    }
    const table = { type: "table", title: "table", id: "table", queryId: query.id } as const
    const rows: WorkspaceQueryRow[] = [0, 1, 0, 1, 0].map((_, i) => ({
        id: 5, label: "r" + i, alias: i === 3 ? "9007199254740993.00" : null,
        extra: "not-selected",
    }))
    const before = JSON.stringify(rows)
    const fields = ["label", "alias"]
    const prepared = projectTransform(table, query, spec, fields, rows)
    assert(prepared, "valid table projection rejected")
    equal(prepared.inputs, rows.map(({ label, alias }) => ({ label, alias })), "authorized SQL nulls preserve position")
    const result = await run(key("projection"), {
        ...single, scope: "page", inputs: prepared.inputs,
        source: "function transform(rows) { return rows.map((r, index) => ({index, value: index + '/' + r.label})) }",
    })
    assert(result.ok, "projected page execution failed")
    const restored = prepared.restore(result.values)
    equal(restored, rows.map(({ label }, index) => index + "/" + label), "duplicate row IDs changed order")
    const trial = { component: table, query, rows, fields,
        candidate: { source: "r => r.label", componentId: table.id, spec: { ...spec, scope: "row" as const } },
        expected: rows.map(row => [String(row.label)]) }
    equal(await tryProposal(trial), "matched", "known good synthetic trial")
    equal(await tryProposal({ ...trial, expected: rows.map(() => ["different"]) }), "mismatch", "semantic mismatch")
    const sibling = { ...table, id: "other" }
    const value: TransformSpec = { ...spec, scope: "value" }
    const signal = new AbortController().signal
    const candidate = { componentId: table.id, spec: value, source: "v => ({text: v.toUpperCase()})" }
    await checkExample(candidate, { inputs: [{ label: "x" }], expected: ["X"] }, signal)
    for (const invalid of [{ inputs: [{ label: "x" }], expected: ["wrong"] }, { inputs: [{ other: false }] }]) {
        let failed = false
        try { await checkExample(candidate, invalid, signal) }
        catch (error) { failed = error instanceof ScriptCheckError && error.code === "contract_invalid" }
        assert(failed, "incorrect synthetic contract passed")
    }
    const all = projectTransform(sibling, query, value, ["label"], rows)
    equal(all?.inputs, rows.map(({ label }) => ({ label })), "unrelated lookup filtered a sibling component")
    const scaled = await run(key("value-proposal"), {
        ...single, source: hundredthDisplay, inputs: [{ value: 12345 }, { value: 0 }, { value: null }],
    })
    assert(scaled.ok, "value proposal failed in the worker")
    equal(scaled.values, ["123.45", "0", null], "value proposal must receive scalars")
    assert(JSON.stringify(rows) === before, "shared query mutated")
    const hidden = { ...table, columns: [{ field: "alias", hidden: true }] }
    assert(!projectTransform(hidden, query, spec, fields, rows), "hidden dependency")
    assert(!projectTransform(table, { ...query, id: "another" }, spec, fields, rows), "unbound query")
    assert(!projectTransform(table, query, spec, [...fields, "extra"], rows),
        "unselected input")
    assert(!projectTransform(table, query, spec, fields, [{ alias: null }]), "missing target")
    assert(!projectTransform(table, query, spec, fields, [{ label: "" }]), "missing alias")
    assert(!projectTransform(table, query, { ...spec, fields: ["label"] }, fields, rows), "expanded server-side projection")
    assert(!projectTransform(table, query, { ...spec, fields }, ["label"], rows), "missing server-side dependency")
    assert(!projectTransform(table, query, value, ["label"], [{ label: "ok" }, {}]), "partial missing field")
    const many = projectTransform(table, query, value, ["label"], Array(201).fill({ label: "a" }))
    assert(many?.inputs.length === 201, "legal row projection dropped at a worker boundary")
    const split = await run(key("split"), { ...single, inputs: many.inputs })
    assert(split.ok && split.values.length === 201 && split.values.every(value => value === "a"), "row batches")
    const page = await run(key("whole"), { ...single, scope: "page", inputs: many.inputs,
        source: "rows => rows.map((_, index) => ({ index, value: String(rows.length) }))" })
    assert(page.ok && page.values.length === 201 && page.values.every(value => value === "201"), "page partitioned")
    let invalidLength = false
    try { prepared.restore(["a"]) } catch { invalidLength = true }
    assert(invalidLength, "invalid result length")
    for (const label of [Number.MAX_SAFE_INTEGER + 1, Infinity, { nested: "no" }, [0]]) {
        assert(!projectTransform(table, query, value, ["label"], [{ label }]), "invalid value accepted")
    }
    const metric = { ...table, type: "metric", field: "label" } as const
    const detail = { ...table, type: "detail" } as const
    for (const component of [metric, detail]) {
        equal(projectTransform(component, query, value, ["label"], rows)?.inputs, [{ label: "r0" }], "single-record component")
        equal(projectTransform(component, query, spec, fields, rows)?.inputs, [{ label: "r0", alias: null }], "page sees only the displayed record")
    }
    const count = { ...table, type: "count" } as const
    const counter = { ...value, target: "count" }
    equal(projectTransform(count, query, counter, ["count"], [{ count: 0, id: 123 }])?.inputs, [{ count: 0 }], "count zero")
    assert(!projectTransform(count, query, { ...counter, scope: "row" }, ["count", "id"], [{ count: 0, id: 1 }]),
        "count leaked an underlying field")
    const chart = { ...table, type: "chart", chartType: "bar", xField: "label", yField: "id" } as const
    equal(projectTransform(chart, query, spec, fields, rows)?.inputs, prepared.inputs, "chart ignored a selected non-axis field")
    const projection = projectTransform({ ...chart, analysis: { summary: true, cumulative: true } }, query,
        { ...value, target: "id" }, ["id"], rows)
    assert(projection, "analysis binding was rejected")
    equal(projection.inputs, [5, 5, 5, 5, 5, 5, 10, 15, 20, 25].map(id => ({ id })), "raw values and derived measures")
    const labels = await run(key("derived"), {
        ...single, inputs: projection.inputs, source: "input => 'shown-' + input",
    })
    assert(labels.ok, "derived value script")
    equal(projection.restore(labels.values), rows.map(() => "shown-5"), "derived values changed source cardinality")
    equal(projection.labels(labels.values)?.get("25"), "shown-25", "derived cumulative label")
    const y: TransformSpec = { ...spec, target: "id", output: "number" }
    equal(projectTransform(chart, query, y, ["id", "label"], rows)?.inputs, rows.map(({ label }) => ({ id: 5, label })), "numeric axis")
}

// Only HTTP grants are simulated. Measure the real dispatch, projection and table
// cell decisions separately from layout of a plain, fully materialized grid.
async function scale(targets: number, read: string) {
    const fields = Array.from({ length: targets }, (_, i) => "c" + i)
    const transforms = fields.map((target, i): TransformBinding => ({
        version: 1, kind: "browser-js", target, scope: (["value", "row", "page"] as const)[i % 3]!, output: "text",
        id: crypto.randomUUID(), digest: target.padEnd(43, "_"), bindingFingerprint: target.padStart(43, "_"),
    }))
    const rows = Array.from({ length: 200 }, (_, r) => Object.fromEntries(fields.map((field, i) => [field, r * 100 + i])))
    const query: WorkspaceQuery = {
        id: "q", table: "t", datasourceId: crypto.randomUUID(), fields,
        operation: queryOperation, sql: "SELECT " + fields.join(", ") + " FROM t",
        limit: rows.length, offset: 0, filters: [],
    }
    const component = { type: "table" as const, id: "scale", title: "scale", queryId: query.id, transforms }
    const lifetime = new AbortController()
    const displays = new Map<string, TransformDisplay>()
    const table = document.createElement("table")
    let first = 0
    try {
        const start = performance.now()
        await Promise.all(transforms.map(binding => displayTransform({
            workspace: "test-workspace", component, query, binding, read, rows, confirmed: false, history: false,
        }, lifetime.signal, result => {
            if (!displays.size) first = performance.now() - start
            displays.set(binding.target, result)
        })))
        const ready = performance.now()
        for (const target of fields) {
            const state = displays.get(target)?.state
            assert(state === "ready", `target ${target} at scale ${targets}: ${state ?? "missing"}`)
        }
        const decisions = tableDecisions(component, { rows, transforms: displays })
        const projected = performance.now()
        for (const [index, row] of rows.entries()) {
            const line = table.insertRow()
            for (const field of fields) {
                const cell = cellContent(row, { field }, decisionAt(decisions, field, index))
                assert(cell.kind === "text", "missing or expired cell")
                line.insertCell().textContent = cell.value
            }
        }
        document.body.append(table)
        assert(table.offsetHeight > 0, "empty grid")
        const end = performance.now()
        for (const [r, row] of rows.entries()) {
            for (const [i, field] of fields.entries()) {
                const expected = field + "/" + (row[field]! + i) * (i + 2)
                assert(table.rows[r]!.cells[i]?.textContent === expected, `wrong column or row at ${field}/${r}`)
            }
        }
        return { targets, cells: rows.length * targets, firstMs: first, readyMs: ready - start,
            decisionsMs: projected - ready, gridMs: end - projected, totalMs: end - start }
    } finally {
        table.remove()
        lifetime.abort()
    }
}

async function scheduling() {
    const target = key("stale")
    success(await run(target))
    const first = run(target, spinning)
    await wait(25)
    const second = run(target, spinning)
    const third = run(target, { ...single, inputs: [{ label: "latest-A" }] })
    failure(await first, "cancelled", "A was replaced")
    failure(await second, "cancelled", "B was replaced")
    success(await third, "latest-A")
    assert(!scheduler.paused(target), "replacement must not mark an interruption")

    const abort = new AbortController()
    const inFlight = run(target, spinning, { signal: abort.signal })
    const queued = run(key("waiting"), spinning)
    const pending = run(key("last"), single, { signal: abort.signal })
    await wait(25)
    abort.abort()
    failure(await inFlight, "cancelled", "cancel active read")
    failure(await pending, "cancelled", "cancel queued read")
    failure(await run(target, single, { signal: abort.signal }), "cancelled", "already revoked read")
    scheduler.stop()
    failure(await queued, "cancelled", "stop all")
    success(await run(target))

    const stalled = run(target, spinning)
    await wait(25)
    scheduler.pause(target)
    failure(await stalled, "cancelled", "pause active target")
    failure(await run(target), "unavailable", "pause blocks automatic execution")
    success(await run(target, single, { explicit: true }))
    assert(scheduler.paused(target), "explicit preview enabled automatic execution")
    success(await run(key("stale", "b")))
    scheduler.resume(target)
    success(await run(target))
}

async function budgets() {
    const active = Array.from({ length: 100 }, (_, i) => run(key("queue" + i), spinning))
    scheduler.stop()
    for (const result of await Promise.all(active)) failure(result, "cancelled", "stop pending work")

    const job = { ...single, inputs: [{ label: "initial" }] }
    const snapshot = run(key("snapshot"), job)
    job.inputs[0].label = "changed"
    job.source = spinning.source
    success(await snapshot, "initial")

    const results = await Promise.all(Array.from({ length: 100 }, (_, i) => run(key("target" + i))))
    for (const result of results) success(result)
    // In-flight payloads stay bounded. Completed tasks free their capacity.
    const large = { ...single, source: "function transform() { return 'ok' }", inputs: [{ label: "a".repeat(500_000) }] }
    const batch = crypto.randomUUID()
    for (let i = 0; i < 8; i++) success(await run(key("large" + i), large, { batch }), "ok")
    success(await run(key("overflow"), large, { batch }), "ok")
    failure(await run(key("oversize"), { ...large, inputs: [{ label: "a".repeat(524288) }] }), "limit", "oversized cell")
    scheduler.stop()
    await wait(1100)
    success(await run(key("retry"), large, { batch }), "ok")
    success(await run(key("new-read"), large), "ok")
}

async function failureModes() {
    const broken = { ...single, source: "function transform() { throw new Error('local-diagnostic-sentinel') }" }
    const target = key("repeat")
    for (let n = 1; n <= 3; n++) {
        failure(await run(target, broken), "runtime_error", "ordinary failure " + n)
        assert(scheduler.paused(target) === (n === 3), "wrong consecutive failure threshold")
    }
    const limit = key("limit")
    failure(await run(limit, spinning), "limit", "time budget")
    assert(scheduler.paused(limit), "limit must pause automatic execution")
    const other = key("independent")
    success(await run(other))
    const stored = JSON.stringify([localStorage, sessionStorage])
    for (const secret of ["local-input-sentinel", "local-diagnostic-sentinel", "function transform"]) {
        assert(!stored.includes(secret), "private data persisted in safety marker")
    }
}

async function afterReload() {
    for (const name of ["repeat", "limit"]) {
        const target = key(name)
        assert(scheduler.paused(target), "pause lost on reload")
        failure(await run(target), "unavailable", "automatic execution after reload")
        scheduler.resume(target)
        success(await run(target))
    }
}

let pending: Promise<SandboxReply> | undefined
const interrupted = key("private", "d")

async function begin() {
    success(await run(key("warm")))
    const dispatch = Worker.prototype.postMessage
    // Resolve only after a job was actually sent. No Worker or execution result is simulated.
    try {
        await new Promise<void>((resolve, reject) => {
            Worker.prototype.postMessage = function (this: Worker, message: unknown, options?: Transferable[] | StructuredSerializeOptions) {
                Reflect.apply(dispatch, this, [message, options])
                if (message && typeof message === "object" && "job" in message) resolve()
            }
            const active = run(interrupted, spinning)
            pending = active
            void active.then(() => reject(Error("ended before dispatch")), reject)
        })
    } finally {
        Worker.prototype.postMessage = dispatch
    }
    const stored = JSON.stringify(localStorage)
    assert(!stored.includes("local-input-sentinel") && !stored.includes("function transform"), "private data in active marker")
}

async function stopped() {
    assert(pending, "missing active request")
    failure(await pending, "cancelled", "revoke all in-flight tasks")
    assert(!scheduler.paused(interrupted), "normal stop confused with crash")
    pending = undefined
}

async function pausedFromAnotherTab() {
    assert(pending, "missing cross-tab request")
    failure(await pending, "cancelled", "another tab paused this target")
    assert(scheduler.paused(interrupted), "remote pause lost")
    pending = undefined
    scheduler.resume(interrupted)
}

async function recovered() {
    failure(await run(interrupted), "unavailable", "orphaned execution marker")
    assert(scheduler.paused(interrupted), "reopening an interrupted target did not pause it")
    success(await run(key("other")))
    scheduler.resume(interrupted)
    success(await run(interrupted))
}

async function noStorage() {
    failure(await run(key("storage")), "unavailable", "auto-run without durable safety markers")
}

async function display(mode: "history" | "denied" | "leased" | "orphan") {
    const lifetime = new AbortController()
    const binding: TransformBinding = {
        version: 1, kind: "browser-js", target: "label", scope: "value", output: "text",
        id: crypto.randomUUID(), digest: "d".repeat(43), bindingFingerprint: "f".repeat(43),
    }
    const updates: TransformDisplay[] = []
    try {
        await displayTransform({
            workspace: "test-workspace", read: "r".repeat(43), confirmed: mode === "leased", history: mode === "history", binding,
            component: { id: "private", type: "table", title: "private", queryId: "q", transforms: [binding] },
            query: { id: "q", sql: "SELECT label FROM t", operation: queryOperation, table: "t", fields: ["label"], datasourceId: crypto.randomUUID(), limit: 50, offset: 0, filters: [] },
            rows: [{ label: "local-input-sentinel", extra: "not-selected" }],
        }, lifetime.signal, (update) => updates.push(update))
        if (mode === "orphan") {
            equal(updates, [{ state: "paused" }], "source access before detecting interrupted run")
            return
        }
        if (mode !== "leased") {
            equal(updates, [{ state: "confirmation" }], "no data or engine before consent")
            return
        }
        const first = updates[0]
        assert(first?.state === "ready", "authorized display missing")
        equal(first.values, ["projected"], "authorization returned raw data")
        const until = performance.now() + 5000
        while (updates.length < 3 && performance.now() < until) await wait(20)
        const next = updates[1]
        assert(next?.state === "ready" && next.deadline > first.deadline, "renewal did not extend lease")
        assert(first.values === next.values, "renewal recomputed the projection")
        equal(updates[2], { state: "paused" }, "revoked lease retained display values")
    } finally {
        lifetime.abort()
    }
}

let changes = 0
let version = ""
let unwatch: (() => void) | undefined

async function startWatching() {
    assert(foreground(), "page initially inactive")
    unwatch = watchRuntime(() => { changes++ })
    version = runtimeVersion()
    await begin()
}

async function checkOffline() {
    await stopped()
    assert(!foreground() && changes > 0 && version !== runtimeVersion(), "offline did not invalidate read")
    version = runtimeVersion()
}

async function lifecycle() {
    assert(foreground() && version !== runtimeVersion(), "online did not renew generation")
    await begin()
    const previous = runtimeVersion()
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }))
    await stopped()
    assert(!foreground() && previous !== runtimeVersion(), "pagehide retained execution")
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))
    assert(foreground() && previous !== runtimeVersion(), "pageshow revived old read")
    await begin()
    const old = browserSession.generation
    const before = runtimeVersion()
    browserSession.expire(old)
    await stopped()
    assert(before !== runtimeVersion(), "expired session retained read")
    const fresh = runtimeVersion()
    browserSession.expire(old)
    assert(fresh === runtimeVersion(), "delayed 401 invalidated fresh session")
    await begin()
    unwatch?.()
    await stopped()
    success(await run(interrupted))
}

async function tryProposal({ candidate, component, query, fields, rows, expected, dictionary, translationKeys }: TrialData) {
    const { source, spec } = candidate
    const projected = projectTransform(component, query, spec, fields, rows)
    if (!projected || !expected.length || expected.length !== rows.length) return "projection"
    const result = await run(key("synthetic-trial"), { source, scope: spec.scope, output: spec.output,
        ...(dictionary && { lookup: { field: spec.target, entries: dictionary } }),
        inputs: projected.inputs, checkOnly: false }, { explicit: true })
    if (!result.ok) return "execution"
    const translations = new Map<string, string>()
    const matched = projected.restore(result.values).every((value, i) => {
        const text = value !== null && typeof value === "object" ? value.text : value
        if (translationKeys) {
            const raw = translationKeys[i]
            if (!raw || typeof text !== "string" || !/\p{Script=Han}/u.test(text)) return false
            if (translations.has(raw)) return translations.get(raw) === text
            translations.set(raw, text)
            return true
        }
        return text !== undefined && typeof text !== "number" && expected[i]!.includes(text)
    })
    return matched && new Set(translations.values()).size === translations.size ? "matched" : "mismatch"
}

Object.assign(window, {
    transformRuntime: {
        tryProposal, projection, scheduling, failureModes, afterReload, begin, recovered, noStorage, budgets,
        foreground, startWatching, checkOffline, lifecycle, display, pausedFromAnotherTab, scale,
        interruptedPaused: () => scheduler.paused(interrupted),
        pauseInterrupted: () => scheduler.pause(interrupted),
    },
})
