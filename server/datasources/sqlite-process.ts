import { fork } from "node:child_process"

type Options = {
    signal?: AbortSignal
    timeout: number
    check?: () => void
    timeoutError?: () => Error
}

// A native SQLite call may still be executing when cancellation arrives. Killing its V8
// thread can abort the entire HTTP process. Keep one OS process per bounded job instead.
export function sqliteProcess<T>(entry: URL, job: object, options: Options): Promise<T> {
    const { signal, timeout, check } = options
    signal?.throwIfAborted()
    // Transport loss after dispatch is an unknown write outcome, never a confirmed refusal.
    const unavailable = () => new Error("SQLite operation failed")
    return new Promise<T>((resolve, reject) => {
        const child = fork(entry, {
            serialization: "advanced", windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
            env: { SystemRoot: process.env.SystemRoot, TMP: process.env.TMP, TEMP: process.env.TEMP,
                TZ: Intl.DateTimeFormat().resolvedOptions().timeZone },
            execArgv: entry.pathname.endsWith(".ts") ? ["--import", "tsx"] : [],
        })
        let result: T | undefined
        let failure: Error | undefined
        const stop = (error: Error) => {
            if (failure) return
            failure = error
            child.kill("SIGKILL")
        }
        const abort = () => stop(unavailable())
        const timer = setTimeout(() => stop(options.timeoutError?.() ?? unavailable()), timeout)
        const send = (message: object | boolean) => {
            try {
                child.send(message, error => { if (error) abort() })
            } catch { abort() }
        }
        signal?.addEventListener("abort", abort, { once: true })
        child.on("error", abort)
        child.once("spawn", () => { if (!failure) send(job) })
        child.on("message", message => {
            if (failure) return
            if (check && typeof message === "object" && message && "check" in message) {
                try { check(); send(true) } catch { send(false) }
            } else result = message as T
        })
        // On Windows an explicit IPC disconnect can omit close. Wait for both exit
        // and IPC drain, with close as the fallback when spawn itself failed.
        let finished = false
        const finish = (code: number | null) => {
            if (finished) return
            finished = true
            clearTimeout(timer)
            signal?.removeEventListener("abort", abort)
            if (failure || code !== 0 || result === undefined) reject(failure ?? unavailable())
            else resolve(result)
        }
        child.once("close", finish)
        child.once("exit", code => {
            if (!child.connected) finish(code)
            else child.once("disconnect", () => finish(code))
        })
        if (signal?.aborted) abort()
    })
}
