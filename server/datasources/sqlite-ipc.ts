import { once } from "node:events"

const parentGone = () => process.exit(1)

// No source path, query, parameters or business data in command arguments or diagnostics.
export async function receiveJob<T>() {
    if (!process.send) throw new Error("Missing SQLite IPC channel")
    process.once("disconnect", parentGone)
    return (await once(process, "message"))[0] as T
}

export function finishJob(value: object) {
    process.send!(value, (error: Error | null) => {
        if (error) process.exitCode = 1
        process.off("disconnect", parentGone)
        process.disconnect()
    })
}
