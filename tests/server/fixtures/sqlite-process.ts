import type { ChildProcess } from "node:child_process"
import { channel } from "node:diagnostics_channel"
import { basename } from "node:path"
import type { TestContext } from "node:test"

type WorkerKind = "sqlite" | "snapshot" | "write"
const children = channel("child_process")

export function observeSqliteProcesses(kind: WorkerKind, observe: (child: ChildProcess) => void) {
    const entries = new Set([kind + "-worker.ts", kind + "-worker.js"])
    let listening = true
    const created = (message: unknown) => {
        const child = (message as { process: ChildProcess }).process
        // The channel reports construction. Arguments are populated only once spawn succeeds.
        child.once("spawn", () => {
            if (listening && child.spawnargs.some(arg => entries.has(basename(arg)))) observe(child)
        })
    }
    children.subscribe(created)
    return () => {
        if (!listening) return
        listening = false
        children.unsubscribe(created)
    }
}

export function onNextSqliteProcess(kind: WorkerKind, observe: (child: ChildProcess) => void) {
    const stop = observeSqliteProcesses(kind, child => {
        stop()
        observe(child)
    })
    return stop
}

export function nextSqliteProcess(t: TestContext, kind: WorkerKind) {
    return new Promise<ChildProcess>(resolve => t.after(onNextSqliteProcess(kind, resolve)))
}

export function hasExited(child: ChildProcess) {
    return child.exitCode !== null || child.signalCode !== null
}
