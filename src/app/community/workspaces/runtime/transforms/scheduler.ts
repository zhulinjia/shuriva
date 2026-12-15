import { transformLimits as limits, transformSourceSchema } from "@shared/schemas/browser-transform"
import { TRANSFORM_TTL_MS } from "@shared/schemas/transform-access"
import { failure, inputSize, measure, validJob, validReply, type SandboxJob, type SandboxReply } from "./protocol.js"
import { TransformSafeMode } from "./safe-mode.js"

type Runner = (job: SandboxJob, signal: AbortSignal) => Promise<SandboxReply>
type Options = { key: string; batch: string; signal: AbortSignal; explicit?: boolean }
type Task = Options & {
    job: SandboxJob
    size: number
    controller: AbortController
    finish: (result: SandboxReply) => void
}
type Round = { remaining: number; bytes: number; last: number }
const viewBytes = 4 * 1024 * 1024

// Different reads for a view can settle together. Retries use their original allowance
// even after the queue drains, including when a previous attempt was cancelled.
class RoundBudget {
    #reads = new Map<string, { round: Round; expires: number }>()
    #recent?: Round

    claim(batch: string, now: number) {
        for (const [id, entry] of this.#reads) {
            if (now >= entry.expires) this.#reads.delete(id)
        }
        const existing = this.#reads.get(batch)
        if (existing) return existing.round
        if (this.#reads.size >= 256) return
        if (!this.#recent || now - this.#recent.last > 1_000) {
            this.#recent = { remaining: 2_000, bytes: viewBytes, last: now }
        }
        this.#reads.set(batch, { round: this.#recent, expires: now + TRANSFORM_TTL_MS })
        return this.#recent
    }
}

export class TransformScheduler {
    readonly #runner: Runner
    readonly #safety: TransformSafeMode
    readonly #now: () => number
    readonly #budget = new RoundBudget()
    readonly #queue: Task[] = []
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

    stop() { this.#cancel() }

    #cancel(key?: string) {
        if (this.#active && (key === undefined || this.#active.key === key)) this.#active.controller.abort()
        for (const task of [...this.#queue]) {
            if (key === undefined || task.key === key) task.controller.abort()
        }
    }

    async run(job: SandboxJob, options: Options): Promise<SandboxReply> {
        const { signal, key, batch, explicit } = options
        if (signal.aborted) return failure("cancelled")
        if (!key || !batch) return failure("contract_invalid")
        this.#cancel(key)
        if (!explicit && this.paused(key)) return failure("unavailable")
        const pending = this.#active && !this.#active.controller.signal.aborted ? [this.#active, ...this.#queue] : this.#queue
        if (pending.length >= limits.sources) return failure("limit")
        if (!validJob(job)) return failure("contract_invalid")
        const size = inputSize(job.inputs)
        if (!transformSourceSchema.safeParse(job.source).success || size > limits.inputBytes ||
            pending.reduce((sum, task) => sum + task.size, size) > viewBytes) return failure("limit")
        let copy: SandboxJob
        try {
            copy = structuredClone(job)
        } catch {
            return failure("contract_invalid")
        }
        const controller = new AbortController()
        return new Promise((resolve) => {
            const finish = (reply: SandboxReply) => {
                signal.removeEventListener("abort", abort)
                controller.signal.removeEventListener("abort", cancel)
                resolve(controller.signal.aborted ? failure("cancelled") : reply)
            }
            const task = { key, batch, signal, explicit, job: copy, size, controller, finish }
            const abort = () => controller.abort()
            const cancel = () => {
                const index = this.#queue.indexOf(task)
                if (index !== -1) {
                    this.#queue.splice(index, 1)
                    finish(failure("cancelled"))
                }
            }
            signal.addEventListener("abort", abort, { once: true })
            controller.signal.addEventListener("abort", cancel, { once: true })
            this.#queue.push(task)
            void this.#drain()
        })
    }

    // One target at a time. runSandbox owns up to two workers for the active target.
    async #drain() {
        if (this.#active) return
        while ((this.#active = this.#queue.shift())) {
            const task = this.#active
            const { key, batch, controller, explicit, job } = task
            const round = this.#budget.claim(batch, this.#now())
            const maximum = Math.min(limits.outputBytes, job.inputs.length * (4 + (job.output === "text" ? limits.textBytes : 24)))
            if (!round || round.remaining <= 0 || task.size + maximum > round.bytes) {
                task.finish(failure("limit"))
                continue
            }
            const result = await this.#safety.run(key, controller, !!explicit, () => this.#execute(task, round))
                .catch(() => failure("unavailable"))
            task.finish(result)
        }
    }

    async #execute(task: Task, round: Round): Promise<SandboxReply> {
        const { job, controller } = task
        const start = this.#now()
        round.bytes -= task.size
        const timer = new AbortController()
        const signal = AbortSignal.any([controller.signal, timer.signal])
        const timeout = setTimeout(() => timer.abort(), round.remaining)
        let interrupt: () => void
        const interrupted = new Promise<SandboxReply>((resolve) => {
            interrupt = () => resolve(failure(controller.signal.aborted ? "cancelled" : "limit"))
            signal.addEventListener("abort", interrupt, { once: true })
        })
        try {
            const result = await Promise.race([this.#runner(job, signal), interrupted])
            if (controller.signal.aborted) return failure("cancelled")
            if (timer.signal.aborted || this.#now() - start >= round.remaining) return failure("limit")
            const reply = validReply(result, job)
            if (reply.ok) {
                for (const value of reply.values) round.bytes -= 4 + measure(value, limits.textBytes)
            }
            return reply
        } catch {
            return failure("unavailable")
        } finally {
            clearTimeout(timeout)
            signal.removeEventListener("abort", interrupt!)
            round.last = this.#now()
            round.remaining -= round.last - start
        }
    }
}
