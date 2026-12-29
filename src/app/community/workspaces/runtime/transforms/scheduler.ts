import { transformLimits as limits, transformSourceSchema } from "@shared/schemas/browser-transform"
import { TRANSFORM_TTL_MS } from "@shared/schemas/transform-access"
import type { TransformValue } from "@shared/transform-result"
import {
    failure, inputSize, outputSize, validJob, validReply, workerBatches, workerRunMs, workerStartMs,
    type SandboxJob, type SandboxReply,
} from "./protocol.js"
import { TransformSafeMode } from "./safe-mode.js"

type Runner = (job: SandboxJob, signal: AbortSignal) => Promise<SandboxReply>
type Options = { key: string; batch: string; signal: AbortSignal; explicit?: boolean }
type Execute = (job: SandboxJob, options: Options) => Promise<SandboxReply>
type Task = { key: string; controller: AbortController; start: () => Promise<void> }

// A cancelled invocation still consumed CPU. Charge only retries of that
// target on that read, never unrelated bindings or time spent waiting.
const attemptMs = workerStartMs + workerRunMs
class InterruptedRuns {
    #spent = new Map<string, { expires: number; elapsed: number }>()

    claim(key: string, batch: string, now: number) {
        for (const [id, entry] of this.#spent) {
            if (now >= entry.expires) this.#spent.delete(id)
        }
        const id = JSON.stringify([key, batch])
        const entry = this.#spent.get(id) ?? { expires: now + TRANSFORM_TTL_MS, elapsed: 0 }
        return {
            remaining: attemptMs - entry.elapsed,
            interrupt: (elapsed: number) => {
                entry.elapsed += elapsed
                this.#spent.set(id, entry)
            },
        }
    }
}

export class TransformScheduler {
    readonly #runner: Runner
    readonly #safety: TransformSafeMode
    readonly #now: () => number
    readonly #interruptions = new InterruptedRuns()
    readonly #queue = new Map<string, Task>()
    #active?: Task

    constructor(runner: Runner, safety = new TransformSafeMode(), now = () => performance.now()) {
        this.#runner = runner
        this.#safety = safety
        this.#now = now
    }

    paused(key: string) { return this.#safety.paused(key) }
    isBlocked(key: string) { return this.#safety.isBlocked(key) }
    resume(key: string) { this.#safety.resume(key) }
    pause(key: string) {
        this.#safety.pause(key)
        this.#cancel(key)
    }

    stop() {
        this.#active?.controller.abort()
        for (const task of this.#queue.values()) task.controller.abort()
    }

    #cancel(key: string) {
        if (this.#active?.key === key) this.#active.controller.abort()
        this.#queue.get(key)?.controller.abort()
    }

    // The page and trial flows enqueue a reference to a read. They do not
    // request a lease or materialize the projection until they own the slot.
    schedule<T>(key: string, signal: AbortSignal,
        action: (signal: AbortSignal, execute: Execute) => Promise<T>): Promise<T | undefined> {
        if (signal.aborted) return Promise.resolve(undefined)
        this.#cancel(key)
        const controller = new AbortController()
        return new Promise((resolve, reject) => {
            const abort = () => controller.abort()
            const cancelled = () => {
                if (!this.#queue.delete(key)) return
                signal.removeEventListener("abort", abort)
                resolve(undefined)
            }
            const start = async () => {
                controller.signal.removeEventListener("abort", cancelled)
                try {
                    const result = await action(controller.signal, (job, options) => {
                        task.key = options.key
                        return this.#execute(job, options, controller)
                    })
                    resolve(controller.signal.aborted ? undefined : result)
                } catch (error) {
                    if (controller.signal.aborted) resolve(undefined)
                    else reject(error)
                } finally {
                    signal.removeEventListener("abort", abort)
                }
            }
            const task = { key, controller, start }
            signal.addEventListener("abort", abort, { once: true })
            controller.signal.addEventListener("abort", cancelled, { once: true })
            this.#queue.set(key, task)
            void this.#drain()
        })
    }

    async #drain() {
        if (this.#active) return
        for (const [key, next] of this.#queue) {
            this.#active = next
            this.#queue.delete(key)
            await next.start()
            this.#active = undefined
        }
    }

    // Direct callers own a mutable job. Snapshot it before yielding.
    async run(job: SandboxJob, options: Options): Promise<SandboxReply> {
        if (options.signal.aborted) return failure("cancelled")
        if (!options.key || !options.batch || !validJob(job, true)) return failure("contract_invalid")
        if (!transformSourceSchema.safeParse(job.source).success) return failure("limit")
        let copy: SandboxJob
        try { copy = structuredClone(job) } catch { return failure("contract_invalid") }
        const reply = await this.schedule(options.key, options.signal, (_, execute) => execute(copy, options))
        return reply ?? failure("cancelled")
    }

    async #execute(job: SandboxJob, options: Options, controller: AbortController): Promise<SandboxReply> {
        const { key, batch, explicit, signal } = options
        if (signal.aborted || controller.signal.aborted) return failure("cancelled")
        if (!key || !batch || !validJob(job, true)) return failure("contract_invalid")
        if (!transformSourceSchema.safeParse(job.source).success) return failure("limit")
        // Expiring one read may stop this invocation. It must not permanently
        // pause a healthy script, or be confused with a superseding render.
        if (this.#interruptions.claim(key, batch, this.#now()).remaining <= 0) return failure("limit")
        const runController = new AbortController()
        const abort = () => runController.abort()
        const lifetime = AbortSignal.any([signal, controller.signal])
        lifetime.addEventListener("abort", abort, { once: true })
        try {
            const run = () => this.#batches(job, key, batch, runController.signal)
            if (job.checkOnly) return await run()
            return await this.#safety.run(key, runController, !!explicit, run)
        } finally {
            lifetime.removeEventListener("abort", abort)
        }
    }

    async #batches(job: SandboxJob, key: string, batch: string, signal: AbortSignal): Promise<SandboxReply> {
        const values: TransformValue[] = []
        let remaining = limits.outputBytes - 1
        for (const part of workerBatches(job)) {
            if (signal.aborted) return failure("cancelled")
            if (inputSize(part.inputs) > limits.inputBytes) return failure("limit")
            const reply = await this.#invoke(part, key, batch, signal)
            if (!reply.ok) return reply
            for (const value of reply.values) {
                remaining -= outputSize(value)
                if (remaining < 0) return failure("limit")
                values.push(value)
            }
        }
        return { ok: true, values }
    }

    async #invoke(job: SandboxJob, key: string, batch: string, cancelled: AbortSignal): Promise<SandboxReply> {
        const start = this.#now()
        const budget = this.#interruptions.claim(key, batch, start)
        if (budget.remaining <= 0) return failure("limit")
        const timer = new AbortController()
        const signal = AbortSignal.any([cancelled, timer.signal])
        const timeout = setTimeout(() => timer.abort(), budget.remaining)
        let interrupt!: () => void
        const interrupted = new Promise<SandboxReply>((resolve) => {
            interrupt = () => resolve(failure(cancelled.aborted ? "cancelled" : "limit"))
            signal.addEventListener("abort", interrupt, { once: true })
        })
        try {
            const result = await Promise.race([this.#runner(job, signal), interrupted])
            if (cancelled.aborted) return failure("cancelled")
            if (timer.signal.aborted || this.#now() - start >= budget.remaining) return failure("limit")
            return validReply(result, job)
        } catch {
            return failure("unavailable")
        } finally {
            clearTimeout(timeout)
            signal.removeEventListener("abort", interrupt)
            if (cancelled.aborted) budget.interrupt(this.#now() - start)
        }
    }
}
