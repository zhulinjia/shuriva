import assert from "node:assert/strict"
import test from "node:test"
import { failure, type SandboxJob, type SandboxReply } from "../../src/app/community/workspaces/runtime/transforms/protocol.js"
import { TransformSafeMode } from "../../src/app/community/workspaces/runtime/transforms/safe-mode.js"
import { TransformScheduler } from "../../src/app/community/workspaces/runtime/transforms/scheduler.js"

// Callbacks only. No interpreter, browser or user source is loaded in these tests.
const job: SandboxJob = { source: "opaque-source", scope: "value", output: "text", inputs: [{ v1: "private-input" }], checkOnly: false }
const options = (key: string, batch = key) => ({ key, batch, signal: new AbortController().signal })
const success: SandboxReply = { ok: true, values: ["private-output"] }
const nextTick = () => new Promise<void>((resolve) => setImmediate(resolve))

function device() {
    const markers = new Map<string, string>()
    const locks = new Map<string, Promise<void>>()
    const storage = {
        getItem: (key: string) => markers.get(key) ?? null,
        setItem: (key: string, value: string) => { markers.set(key, value) },
        removeItem: (key: string) => { markers.delete(key) },
    }
    function lock<T>(key: string, signal: AbortSignal, execute: () => Promise<T>) {
        const pending = (locks.get(key) ?? Promise.resolve()).then(() => {
            signal.throwIfAborted()
            return execute()
        })
        locks.set(key, pending.then(() => {}, () => {}))
        return pending
    }
    return { markers, storage, lock }
}

test("new reads replace active and queued reads, never publish late replies, and stop releases every waiter", async () => {
    const local = device()
    const pending: ((reply: SandboxReply) => void)[] = []
    const signals: AbortSignal[] = []
    const scheduler = new TransformScheduler((_, signal) => new Promise((resolve) => {
        signals.push(signal)
        pending.push(resolve)
    }), new TransformSafeMode(local))
    const a = scheduler.run(job, options("target", "read-a"))
    await nextTick()
    const b = scheduler.run(job, options("target", "read-b"))
    const c = scheduler.run(job, options("target", "read-c"))
    assert.deepEqual(await a, failure("cancelled"))
    assert.deepEqual(await b, failure("cancelled"))
    await nextTick()
    assert.equal(signals.length, 2)
    assert.equal(signals[0]?.aborted, true)
    pending[0]!({ ok: true, values: ["obsolete"] })
    pending[1]!(success)
    assert.deepEqual(await c, success)
    const tasks = Array.from({ length: 16 }, (_, i) => scheduler.run(job, options("target-" + i)))
    await nextTick()
    assert.equal(signals.length, 3)
    assert.deepEqual(await scheduler.run(job, options("overflow")), failure("limit"))
    scheduler.stop()
    for (const reply of await Promise.all(tasks)) assert.deepEqual(reply, failure("cancelled"))
    assert.equal(local.markers.size, 0)
    const again = scheduler.run(job, options("another"))
    await nextTick()
    pending.at(-1)!(success)
    assert.deepEqual(await again, success)
})

test("queue snapshots are immutable and external abort removes only the affected job", async () => {
    const seen: unknown[] = []
    const scheduler = new TransformScheduler(async (task) => {
        seen.push(task.inputs[0]?.v1)
        await nextTick()
        return success
    }, new TransformSafeMode(device()))
    const controller = new AbortController()
    const original = structuredClone(job)
    const first = scheduler.run(job, options("first"))
    const second = scheduler.run(original, options("second"))
    const third = scheduler.run(job, { ...options("third"), signal: controller.signal })
    original.inputs[0]!.v1 = "unrelated"
    controller.abort()
    assert.deepEqual(await third, failure("cancelled"))
    assert.deepEqual(await Promise.all([first, second]), [success, success])
    assert.deepEqual(seen, ["private-input", "private-input"])
})

test("an orphan is paused before execution, while a second live tab waits for the first tab", async () => {
    const live = device()
    let finish!: (value: SandboxReply) => void
    const first = new TransformScheduler(() => new Promise((resolve) => { finish = resolve }), new TransformSafeMode(live))
    const second = new TransformScheduler(async () => success, new TransformSafeMode(live))
    const result = first.run(job, options("target"))
    await nextTick()
    const [name, value] = [...live.markers][0]!
    assert.equal(value, "running")
    assert(!name.includes("private-input") && !name.includes("opaque-source"))
    const blocked = second.isBlocked("target")
    const crashed = device()
    crashed.markers.set(name, value)
    const reopen = new TransformScheduler(async () => success, new TransformSafeMode(crashed))
    assert(await reopen.isBlocked("target"))
    assert.equal(crashed.markers.get(name), "paused")
    assert.deepEqual(await reopen.run(job, options("target")), failure("unavailable"))
    assert.deepEqual(await reopen.run(job, { ...options("target"), explicit: true }), success)
    assert(reopen.paused("target"))
    reopen.resume("target")
    assert.deepEqual(await reopen.run(job, options("target")), success)
    finish(success)
    assert.deepEqual(await result, success)
    assert.equal(await blocked, false)
    assert.equal(live.markers.size, 0)
})

test("manual pause wins over an in-flight reply and fails closed without local persistence", async () => {
    const local = device()
    const first = new TransformScheduler(async () => { await nextTick(); return success }, new TransformSafeMode(local))
    const second = new TransformScheduler(async () => success, new TransformSafeMode(local))
    const result = first.run(job, options("target"))
    await nextTick()
    second.pause("target")
    assert.deepEqual(await result, failure("cancelled"))
    assert(first.paused("target"))
    assert(!first.paused("other"))
    const fallback = new TransformScheduler(async () => success, new TransformSafeMode(null))
    assert(await fallback.isBlocked("target"))
    assert.deepEqual(await fallback.run(job, options("target")), failure("unavailable"))
    assert.deepEqual(await fallback.run(job, { ...options("target"), explicit: true }), success)
    local.storage.setItem = () => { throw Error("denied") }
    assert.deepEqual(await first.run(job, options("other")), failure("unavailable"))
    assert(await first.isBlocked("other"))
})

test("ordinary errors pause after three consecutive failures, crashes and resource limits pause immediately", async () => {
    const local = device()
    let reply: SandboxReply = failure("runtime_error")
    const create = () => new TransformScheduler(async () => reply, new TransformSafeMode(local))
    const scheduler = create()
    for (let i = 0; i < 2; i++) {
        assert.deepEqual(await scheduler.run(job, options("alpha")), reply)
        assert(!scheduler.paused("alpha"))
    }
    reply = success
    assert.deepEqual(await scheduler.run(job, options("alpha")), success)
    reply = failure("contract_invalid")
    for (let i = 1; i <= 3; i++) {
        assert.deepEqual(await create().run(job, options("alpha")), reply)
        assert.equal(scheduler.paused("alpha"), i === 3)
    }
    reply = failure("limit")
    assert.deepEqual(await scheduler.run(job, options("beta")), reply)
    assert(create().paused("beta"))
    const crash = new TransformScheduler(async () => { throw Error("private-failure") }, new TransformSafeMode(local))
    assert.deepEqual(await crash.run(job, options("gamma")), failure("unavailable"))
    assert(scheduler.paused("gamma"))
    assert.deepEqual([...local.markers.values()], ["paused", "paused", "paused"])
})

test("distinct reads share elapsed budget, retries and stop do not reset a spent read", async () => {
    let now = 0
    let calls = 0
    const scheduler = new TransformScheduler(async () => {
        calls++
        now += 700
        return success
    }, new TransformSafeMode(device()), () => now)
    assert.deepEqual(await scheduler.run(job, options("one")), success)
    assert.deepEqual(await scheduler.run(job, options("two")), success)
    assert.deepEqual(await scheduler.run(job, options("three")), failure("limit"))
    scheduler.stop()
    now += 2_000
    assert.deepEqual(await scheduler.run(job, options("one")), failure("limit"))
    assert.equal(calls, 3)
    assert.deepEqual(await scheduler.run(job, options("one", "fresh")), success)
})

test("view budget debits actual input and output before another task can cross the Worker boundary", async () => {
    const large = { ...job, inputs: Array.from({ length: 200 }, () => ({ v1: "a".repeat(2_500) })) }
    const reply: SandboxReply = { ok: true, values: large.inputs.map(() => "b".repeat(1_250)) }
    let runs = 0
    const scheduler = new TransformScheduler(async () => { runs++; return reply }, new TransformSafeMode(device()), () => 0)
    for (let i = 0; i < 5; i++) assert.deepEqual(await scheduler.run(large, options("target" + i)), reply)
    assert.deepEqual(await scheduler.run(large, options("last")), failure("limit"))
    assert.deepEqual(await scheduler.run({ ...job, inputs: [{ v1: "x".repeat(524_288) }] }, options("too-large")), failure("limit"))
    assert.equal(runs, 5)
    assert(!scheduler.paused("last"))
})
