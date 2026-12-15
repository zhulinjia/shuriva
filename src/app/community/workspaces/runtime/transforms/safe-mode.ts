import { failure, type SandboxReply } from "./protocol.js"

type Execute = () => Promise<SandboxReply>
type Device = {
    storage: Pick<Storage, "getItem" | "setItem" | "removeItem">
    lock: <T>(key: string, signal: AbortSignal, execute: () => Promise<T>) => Promise<T>
}

function browserDevice(): Device | null {
    try {
        if (!globalThis.navigator?.locks || !globalThis.localStorage) return null
        return {
            storage: localStorage,
            lock: (key, signal, execute) => navigator.locks.request(key, {
                signal: AbortSignal.any([signal, AbortSignal.timeout(4_000)]),
            }, execute),
        }
    } catch {
        return null
    }
}

const marker = (key: string) => "shuriva:transform:" + key

function outcome(previous: string | null, reply: SandboxReply) {
    if (previous === "paused") return "paused"
    if (reply.ok) return null
    if (reply.code === "cancelled") return previous
    if (reply.code === "limit" || reply.code === "unavailable" || previous === "2") return "paused"
    return previous === "1" ? "2" : "1"
}

export class TransformSafeMode {
    #device: Device | null

    constructor(device = browserDevice()) {
        this.#device = device
    }

    paused(key: string) {
        try {
            if (!this.#device) return true
            const status = this.#device.storage.getItem(marker(key))
            // "running" may belong to another live tab. Only the lock holder can diagnose a crash.
            return status !== null && !["1", "2", "running"].includes(status)
        } catch {
            return true
        }
    }

    async isBlocked(key: string) {
        const device = this.#device
        if (!device) return true
        try {
            const name = marker(key)
            if (device.storage.getItem(name) !== "running") return this.paused(key)
            return await device.lock(name, AbortSignal.timeout(4_000), async () => {
                if (device.storage.getItem(name) === "running") device.storage.setItem(name, "paused")
                return this.paused(key)
            })
        } catch {
            return true
        }
    }

    pause(key: string) {
        try {
            this.#device?.storage.setItem(marker(key), "paused")
        } catch {
            this.#device = null
        }
    }

    resume(key: string) {
        try {
            if (this.paused(key)) this.#device?.storage.removeItem(marker(key))
        } catch {
            this.#device = null
        }
    }

    async run(key: string, controller: AbortController, explicit: boolean, execute: Execute): Promise<SandboxReply> {
        const device = this.#device
        const { signal } = controller
        if (signal.aborted) return failure("cancelled")
        if (!device) return explicit ? execute() : failure("unavailable")
        const name = marker(key)
        let acquired = false
        try {
            return await device.lock(name, signal, async () => {
                if (signal.aborted) return failure("cancelled")
                acquired = true
                const { storage } = device
                let previous = storage.getItem(name)
                if (previous !== null && previous !== "1" && previous !== "2") {
                    // An unfinished marker with no live owner survives reload as a hard pause.
                    previous = "paused"
                    storage.setItem(name, previous)
                    if (!explicit) return failure("unavailable")
                }
                // Explicit trials while paused never grant automatic execution, even on success.
                const current = previous === "paused" ? "paused" : "running"
                storage.setItem(name, current)
                if (storage.getItem(name) !== current) return failure("unavailable")
                const changed = (event: StorageEvent) => {
                    if (event.key !== name && event.key !== null) return
                    try {
                        if (storage.getItem(name) !== current) controller.abort()
                    } catch {
                        controller.abort()
                    }
                }
                if (typeof window !== "undefined") window.addEventListener("storage", changed)
                try {
                    const reply = await execute().catch(() => failure("unavailable"))
                    if (storage.getItem(name) !== current) return failure("cancelled")
                    const result = signal.aborted ? failure("cancelled") : reply
                    const next = outcome(previous, result)
                    if (next === null) storage.removeItem(name)
                    else storage.setItem(name, next)
                    return result
                } finally {
                    if (typeof window !== "undefined") window.removeEventListener("storage", changed)
                }
            })
        } catch {
            // Storage can be readable but reject writes. Do not keep re-requesting
            // source after a failed marker write. A busy lock is only transient.
            if (acquired) this.#device = null
            return failure(signal.aborted ? "cancelled" : "unavailable")
        }
    }
}
