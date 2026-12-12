import { ServiceError } from "../../errors.js"

/** A single deadline covers acquisition, the read-only transaction, and rollback. */
export async function withReadTransaction<C, T>(
    acquire: () => Promise<C>,
    begin: (connection: C) => Promise<unknown>,
    rollback: (connection: C) => Promise<unknown>,
    release: (connection: C, broken: boolean) => void,
    operation: (connection: C) => Promise<T>,
    signal?: AbortSignal,
): Promise<T> {
    const deadline = AbortSignal.timeout(8_000)
    const stop = signal ? AbortSignal.any([deadline, signal]) : deadline
    stop.throwIfAborted()
    let acquired: C | undefined
    let rejectAbort: (error: Error) => void = () => {}
    const aborted = new Promise<never>((_, reject) => {
        rejectAbort = reject
    })
    const onAbort = () => {
        if (acquired !== undefined) {
            release(acquired, true)
            acquired = undefined
        }
        rejectAbort(new ServiceError("unavailable", "数据库操作已取消或超时。", "query_interrupted"))
    }
    stop.addEventListener("abort", onAbort, { once: true })
    let reusable = false
    try {
        const transaction = async () => {
            const connection = await acquire()
            if (stop.aborted) {
                release(connection, false)
                stop.throwIfAborted()
            }
            acquired = connection
            await begin(connection)
            stop.throwIfAborted()
            const result = await operation(connection)
            stop.throwIfAborted()
            await rollback(connection)
            reusable = true
            return result
        }
        return await Promise.race([transaction(), aborted])
    } finally {
        stop.removeEventListener("abort", onAbort)
        if (acquired !== undefined) release(acquired, !reusable)
    }
}
