import { ServiceError } from "../../errors.js"

const WORKER_LIMIT = 4
const WAIT_LIMIT = 40
const WAIT_TIMEOUT_MS = 15_000

function interrupted() {
    return new ServiceError("unavailable", "数据库操作已取消或超时。", "query_interrupted")
}

/** One FIFO per datasource. Schema reads and queries share the same worker slots. */
export class SqliteQueue {
    private active = 0
    private readonly waiting = new Set<{ resume(): void; cancel(): void }>()
    private shutdown?: Promise<void>
    private drained?: () => void

    async run<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
        if (this.shutdown || signal?.aborted) throw interrupted()
        const deadline = performance.now() + WAIT_TIMEOUT_MS
        if (this.active < WORKER_LIMIT) this.active++
        else await this.wait(signal)

        try {
            // A slot may have been handed off just before release, abort or a delayed timeout.
            if (this.shutdown || signal?.aborted || performance.now() >= deadline) throw interrupted()
            return await operation()
        } finally {
            const next = this.waiting.values().next().value
            if (next) next.resume()
            else if (--this.active === 0) this.drained?.()
        }
    }

    private wait(signal?: AbortSignal) {
        if (this.waiting.size >= WAIT_LIMIT) throw new ServiceError("rate_limited", "数据源连接繁忙，请稍后重试。")
        return new Promise<void>((resolve, reject) => {
            const cleanup = () => {
                this.waiting.delete(entry)
                clearTimeout(timer)
                signal?.removeEventListener("abort", entry.cancel)
            }
            const entry = {
                resume() {
                    cleanup()
                    resolve()
                },
                cancel() {
                    cleanup()
                    reject(interrupted())
                },
            }
            const timer = setTimeout(entry.cancel, WAIT_TIMEOUT_MS)
            signal?.addEventListener("abort", entry.cancel, { once: true })
            this.waiting.add(entry)
        })
    }

    close(): Promise<void> {
        this.shutdown ??= new Promise<void>((resolve) => {
            for (const entry of this.waiting) entry.cancel()
            if (this.active) this.drained = resolve
            else resolve()
        })
        return this.shutdown
    }
}
