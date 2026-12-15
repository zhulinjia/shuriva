import { projectTransform } from "@/app/community/workspaces/runtime/transforms/project"
import { displayTransform } from "@/app/community/workspaces/runtime/transforms/display"
import type { TransformDisplay } from "@/components/workspace-blocks/shared/types"
import type { SandboxJob, SandboxReply } from "@/app/community/workspaces/runtime/transforms/protocol"
import {
    foreground, privateKey, runtimeVersion, transformScheduler, watchRuntime,
} from "@/app/community/workspaces/runtime/transforms/runtime"
import { browserSession } from "@/services/api/session-lifecycle"
import { getLookupMatchField } from "@shared/file-lookup"
import type { TransformBinding, TransformSpec } from "@shared/schemas/browser-transform"
import type { WorkspaceQuery } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"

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
        id: "q", table: "t", datasourceId: crypto.randomUUID(), fields: ["id", "label", "alias", "__shuriva_lookup_matched"],
        lookup: { relationId: crypto.randomUUID(), fields: [{ field: "key", as: "alias" }] },
        limit: 50, offset: 0, filters: [],
    }
    const match = getLookupMatchField(query.fields)
    const spec: TransformSpec = {
        version: 1, kind: "browser-js", target: "label", scope: "page", output: "text",
    }
    const table = { type: "table", title: "table", id: "table", queryId: query.id } as const
    const rows: WorkspaceQueryRow[] = [0, 1, 0, 1, 0].map((matched, i) => ({
        id: 5, label: "r" + i, alias: i === 3 ? "9007199254740993.00" : null, [match]: matched,
        extra: "not-selected", __shuriva_lookup_matched: 1,
    }))
    const before = JSON.stringify(rows)
    const fields = ["label", "alias"]
    const prepared = projectTransform(table, query, spec, fields, rows)
    assert(prepared, "valid table projection rejected")
    equal(prepared.inputs, [{ label: "r1", alias: null }, { label: "r3", alias: "9007199254740993.00" }], "field isolation")
    const result = await run(key("projection"), {
        ...single, scope: "page", inputs: prepared.inputs,
        source: "function transform(rows) { return rows.map((r, index) => ({index, value: index + '/' + r.label})) }",
    })
    assert(result.ok, "projected page execution failed")
    const restored = prepared.restore(result.values)
    assert(restored.length === 5 && restored[0] === undefined && restored[2] === undefined && restored[4] === undefined,
        "restore first, middle and last unmatched rows")
    assert(restored[1] === "0/r1" && restored[3] === "1/r3", "duplicate row IDs changed order")
    const sibling = { ...table, id: "other" }
    const value: TransformSpec = { ...spec, scope: "value" }
    const all = projectTransform(sibling, query, value, ["label"], rows)
    equal(all?.inputs, rows.map(({ label }) => ({ label })), "unrelated lookup filtered a sibling component")
    assert(JSON.stringify(rows) === before, "shared query mutated")
    const hidden = { ...table, columns: [{ field: "alias", hidden: true }] }
    assert(!projectTransform(hidden, query, spec, fields, rows), "hidden dependency")
    assert(!projectTransform(table, { ...query, id: "another" }, spec, fields, rows), "unbound query")
    assert(!projectTransform(table, query, spec, [...fields, "extra"], rows),
        "unselected input")
    const withoutMatches = projectTransform(table, query, spec, fields, rows.filter((row) => row[match] === 0))
    assert(withoutMatches?.inputs.length === 0, "no matches must yield no guest work")
    assert(!projectTransform(table, query, spec, fields, [{ [match]: 0, alias: null }]), "missing target on unmatched row")
    assert(!projectTransform(table, query, spec, fields, [{ label: "", alias: null }]), "missing lookup marker")
    assert(!projectTransform(table, query, spec, fields, [{ ...rows[0], [match]: 2 }]), "invalid lookup marker")
    assert(!projectTransform(table, query, value, ["label"], [{ label: "ok" }, {}]), "partial missing field")
    assert(!projectTransform(table, query, value, ["label"], Array(201).fill({ label: "a" })), "unbounded row projection")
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
        assert(!projectTransform(component, query, spec, fields, rows), "single-record component accepted page input")
    }
    const chart = { ...table, type: "chart", chartType: "bar", xField: "label", yField: "id" } as const
    equal(projectTransform(chart, query, spec, fields, rows)?.inputs, prepared.inputs, "chart ignored a selected non-axis field")
    const y: TransformSpec = { ...spec, target: "id", output: "number" }
    equal(projectTransform(chart, query, y, ["id", "label"], rows)?.inputs, rows.map(({ label }) => ({ id: 5, label })), "numeric axis")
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
    const active = Array.from({ length: 16 }, (_, i) => run(key("queue" + i), spinning))
    failure(await run(key("queue-overflow")), "limit", "pending target count")
    scheduler.stop()
    for (const result of await Promise.all(active)) failure(result, "cancelled", "stop pending work")

    const job = { ...single, inputs: [{ label: "initial" }] }
    const snapshot = run(key("snapshot"), job)
    job.inputs[0].label = "changed"
    job.source = spinning.source
    success(await snapshot, "initial")

    // Each invocation is below the per-target cap. Eight inputs fit in 4 MiB.
    const large = { ...single, source: "function transform() { return 'ok' }", inputs: [{ label: "a".repeat(500_000) }] }
    const batch = crypto.randomUUID()
    for (let i = 0; i < 8; i++) success(await run(key("large" + i), large, { batch }), "ok")
    failure(await run(key("overflow"), large, { batch }), "limit", "aggregate byte allowance")
    scheduler.stop()
    await wait(1100)
    failure(await run(key("retry"), large, { batch }), "limit", "retry reset the same read's allowance")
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
            query: { id: "q", table: "t", fields: ["label"], datasourceId: crypto.randomUUID(), limit: 50, offset: 0, filters: [] },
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

Object.assign(window, {
    transformRuntime: {
        projection, scheduling, failureModes, afterReload, begin, recovered, noStorage, budgets,
        foreground, startWatching, checkOffline, lifecycle, display, pausedFromAnotherTab,
        interruptedPaused: () => scheduler.paused(interrupted),
        pauseInterrupted: () => scheduler.pause(interrupted),
    },
})
