type Pending<T> = { task: Promise<T>; controller: AbortController; readers: number }

/** Share only unfinished work. Each reader can leave without cancelling the other readers. */
export class InFlight<T> {
    readonly #pending = new Map<string, Pending<T>>()

    async read(key: string, signal: AbortSignal | undefined, start: (signal: AbortSignal) => Promise<T>) {
        signal?.throwIfAborted()
        let entry = this.#pending.get(key)
        if (!entry) {
            const controller = new AbortController()
            const task = start(controller.signal).finally(() => {
                if (this.#pending.get(key)?.controller === controller) this.#pending.delete(key)
            })
            entry = { task, controller, readers: 0 }
            this.#pending.set(key, entry)
        }
        entry.readers++
        const { task } = entry
        let onAbort: (() => void) | undefined
        try {
            if (!signal) return await task
            return await new Promise<T>((resolve, reject) => {
                onAbort = () => reject(signal.reason)
                signal.addEventListener("abort", onAbort, { once: true })
                if (signal.aborted) onAbort()
                task.then(resolve, reject)
            })
        } finally {
            if (onAbort) signal?.removeEventListener("abort", onAbort)
            if (--entry.readers === 0 && this.#pending.get(key) === entry) {
                this.#pending.delete(key)
                entry.controller.abort()
            }
        }
    }
}
