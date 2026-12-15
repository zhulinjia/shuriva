import { browserSession } from "@/services/api/session-lifecycle"
import { TransformScheduler } from "./scheduler"

let scheduler: TransformScheduler | undefined
export function transformScheduler() {
    return scheduler ??= new TransformScheduler(async (job, signal) => {
        const { runSandbox } = await import("./sandbox")
        return runSandbox(job, signal)
    })
}

export function privateKey(workspace: string, component: string, digest: string) {
    // Community has one local administrator. Storage and locks are scoped to this origin.
    return JSON.stringify([workspace, component, digest])
}

const subscribers = new Set<() => void>()
let epoch = 0
let hidden = false
let unsubscribe: (() => void) | undefined

function invalidate() {
    epoch++
    scheduler?.stop()
    for (const notify of subscribers) notify()
}

function suspend() {
    hidden = true
    invalidate()
}

function awaken() {
    hidden = false
    invalidate()
}

export function foreground() {
    return !hidden && navigator.onLine && document.visibilityState === "visible"
}

export function runtimeVersion() {
    return (foreground() ? "active" : "inactive") + epoch + "-" + browserSession.generation
}

export function watchRuntime(notify: () => void) {
    if (!subscribers.size) {
        hidden = false
        window.addEventListener("offline", invalidate)
        window.addEventListener("online", invalidate)
        window.addEventListener("pagehide", suspend)
        window.addEventListener("pageshow", awaken)
        document.addEventListener("visibilitychange", invalidate)
        unsubscribe = browserSession.onExpired(invalidate)
    }
    subscribers.add(notify)
    return () => {
        subscribers.delete(notify)
        if (subscribers.size) return
        window.removeEventListener("offline", invalidate)
        window.removeEventListener("online", invalidate)
        window.removeEventListener("pagehide", suspend)
        window.removeEventListener("pageshow", awaken)
        document.removeEventListener("visibilitychange", invalidate)
        unsubscribe?.()
        scheduler?.stop()
    }
}
