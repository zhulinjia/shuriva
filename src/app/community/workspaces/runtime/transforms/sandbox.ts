import { transformSourceSchema, transformLimits } from "@shared/schemas/browser-transform"
import { transformWorkerPolicy } from "@shared/transform-csp"
import type { TransformValue } from "@shared/transform-result"
import workerUrl from "./sandbox-worker.ts?worker&url"
import wasmUrl from "@jitl/quickjs-wasmfile-release-sync/wasm?url"
import { failure, inputSize, partitions, validJob, validReply, workerCapacity, workerStartMs, workerRunMs, type SandboxJob, type SandboxReply } from "./protocol"

declare const __SHURIVA_ENGINE_HASH__: string
let loading: Promise<ArrayBuffer> | undefined
let trustedModule: WebAssembly.Module | undefined

async function readEngine() {
    if (!globalThis.crypto?.subtle) throw new Error()
    const urls = [workerUrl, wasmUrl].map((url) => new URL(url, location.href))
    if (urls.some((url) => url.origin !== location.origin || !/^https?:$/.test(url.protocol))) throw new Error()
    const options = { credentials: "omit", redirect: "error", signal: AbortSignal.timeout(3000) } as const
    const [head, response] = await Promise.all([fetch(urls[0], { ...options, method: "HEAD" }), fetch(urls[1], options)])
    if (!head.ok || head.headers.get("Content-Security-Policy") !== transformWorkerPolicy || !response.ok
        || response.headers.get("Content-Type")?.split(";")[0] !== "application/wasm") throw new Error()
    const reader = response.body?.getReader()
    if (!reader) throw new Error()
    const buffer = new Uint8Array(2 * 1024 * 1024)
    let size = 0
    while (true) {
        const result = await reader.read()
        if (result.done) break
        if (size + result.value.length > buffer.length) {
            await reader.cancel()
            throw new Error()
        }
        buffer.set(result.value, size)
        size += result.value.length
    }
    const bytes = buffer.buffer.slice(0, size)
    const hash = await crypto.subtle.digest("SHA-256", bytes)
    if (Array.from(new Uint8Array(hash), (v) => v.toString(16).padStart(2, "0")).join("") !== __SHURIVA_ENGINE_HASH__) throw new Error()
    return bytes
}

function engineBytes() {
    return loading ??= readEngine().catch((error: unknown) => {
        loading = undefined
        throw error
    })
}

const idle = new Map<Worker, { timer: number; expires: number }>()
export function clearIdleWorkers() {
    for (const [worker, { timer }] of idle) {
        clearTimeout(timer)
        worker.terminate()
    }
    idle.clear()
}

function release(worker: Worker) {
    worker.onmessage = null
    worker.onmessageerror = null
    worker.onerror = null
    const timer = window.setTimeout(() => {
        idle.delete(worker)
        worker.terminate()
    }, 3000)
    idle.set(worker, { timer, expires: performance.now() + 3000 })
}

function takeIdle() {
    for (const [worker, { timer, expires }] of idle) {
        idle.delete(worker)
        clearTimeout(timer)
        if (expires > performance.now()) return worker
        worker.terminate()
    }
}

let running = 0

export function runSandbox(input: SandboxJob, signal?: AbortSignal): Promise<SandboxReply> {
    if (signal?.aborted) return Promise.resolve(failure("cancelled"))
    if (!validJob(input)) return Promise.resolve(failure("contract_invalid"))
    const count = input.scope === "page" ? 1 : partitions(input.inputs.length)
    if (running + count > workerCapacity || !transformSourceSchema.safeParse(input.source).success || inputSize(input.inputs) > transformLimits.inputBytes) {
        return Promise.resolve(failure("limit"))
    }
    const { source, scope, output, checkOnly } = input
    const job = { source, scope, output, checkOnly, inputs: input.inputs.map((row) => ({ ...row })),
        ...(input.lookup && { lookup: structuredClone(input.lookup) }) }
    const width = Math.ceil(job.inputs.length / count)
    const parts = Array.from({ length: count }, (_, i) => ({ ...job, inputs: job.inputs.slice(i * width, (i + 1) * width) }))
    return executeParts(job, parts, signal)
}

function executeParts(job: SandboxJob, parts: SandboxJob[], signal?: AbortSignal): Promise<SandboxReply> {
    const count = parts.length
    running += count
    return new Promise((resolve) => {
        const workers: Worker[] = []
        const results: TransformValue[][] = []
        let finished = false
        let ready = 0
        let pending = count
        let deadline = performance.now() + workerStartMs
        let timer = window.setTimeout(() => finish(failure("unavailable")), workerStartMs)
        const cancel = () => finish(failure("cancelled"))
        function finish(reply: SandboxReply) {
            if (finished) return
            finished = true
            clearTimeout(timer)
            signal?.removeEventListener("abort", cancel)
            for (const worker of workers) {
                if (reply.ok) release(worker)
                else worker.terminate()
            }
            running -= count
            resolve(reply)
        }
        // Every shard has the same wall-clock deadline. No rows leave until all workers are ready.
        function prepared() {
            if (finished || ++ready !== count) return
            if (performance.now() > deadline) return finish(failure("unavailable"))
            clearTimeout(timer)
            const end = performance.now() + 500
            deadline = end + 500
            timer = window.setTimeout(() => finish(failure("limit")), workerRunMs)
            workers.forEach((worker, i) => worker.postMessage({
                job: parts[i], count, deadline: performance.timeOrigin + end,
            }))
        }
        signal?.addEventListener("abort", cancel, { once: true })
        void engineBytes().then((bytes) => {
            if (finished) return
            for (let i = 0; i < count; i++) {
                const spare = takeIdle()
                const worker = spare ?? new Worker(workerUrl, { type: "module", name: "component-transform" })
                workers.push(worker)
                worker.onerror = (event) => {
                    event.preventDefault()
                    finish(failure("unavailable"))
                }
                worker.onmessageerror = () => finish(failure("unavailable"))
                let started = Boolean(spare)
                worker.onmessage = ({ data }) => {
                    if (finished) return
                    if (performance.now() > deadline) return finish(failure("limit"))
                    if (!started) {
                        if (data instanceof WebAssembly.Module) trustedModule = data
                        else if (data !== "ready" || !trustedModule) return finish(failure("unavailable"))
                        started = true
                        return prepared()
                    }
                    if (ready !== count || results[i]) return finish(failure("contract_invalid"))
                    const reply = validReply(data, parts[i]!)
                    if (!reply.ok) return finish(reply)
                    results[i] = reply.values
                    if (--pending === 0) finish(validReply({ ok: true, values: results.flat() }, job))
                }
                if (spare) prepared()
                else if (trustedModule) worker.postMessage(trustedModule)
                else {
                    const copy = bytes.slice(0)
                    worker.postMessage(copy, [copy])
                }
            }
        }).catch(() => finish(failure("unavailable")))
    })
}
