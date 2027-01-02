import { randomUUID } from "node:crypto"
import { closeSync, lstatSync, openSync, readdirSync, realpathSync } from "node:fs"
import { join } from "node:path"
import type { ApiField } from "../../../shared/schemas/api-source.js"
import { uuidSchema } from "../../../shared/schemas/identifiers.js"
import { ServiceError } from "../../errors.js"
import type { Storage } from "../../storage.js"
import { storagePaths } from "../../storage-paths.js"
import { SqliteQueue } from "../adapters/sqlite-queue.js"
import type { CompiledQuery, PreparedRead, QueryRow } from "../contracts.js"
import { discardArtifact, discardIdleStage, reserveStage } from "../files/snapshot-staging.js"
import { sqliteProcess } from "../sqlite-process.js"

type Row = Record<string, string | number | boolean | null>
type Columns = readonly Pick<ApiField, "key" | "type">[]
export type ApiSnapshotJob =
    | { kind: "append"; path: string; fields: Columns; start: number; rows: Row[] }
    | { kind: "empty"; fields: Columns; query: CompiledQuery }
    | { kind: "execute"; path: string; query: CompiledQuery; expectedFields?: readonly string[] }

type Reply<T> = { result: T } | { error: true; reason?: string; diagnostic?: string }
const entry = new URL(import.meta.url.endsWith(".ts") ? "./snapshot-worker.ts" : "./snapshot-worker.js", import.meta.url)

function unavailable() {
    return new ServiceError("unavailable", "接口临时数据不可用，请重新读取。")
}

async function run<T>(job: ApiSnapshotJob, signal?: AbortSignal): Promise<T> {
    const reply = await sqliteProcess<Reply<T>>(entry, job, { signal, timeout: 7000 }).catch(() => { throw unavailable() })
    if ("result" in reply) return reply.result
    if (reply.reason === "sql_invalid" && reply.diagnostic) throw new ServiceError("invalid_input", reply.diagnostic, reply.reason)
    if (reply.reason === "query_result_too_large") {
        throw new ServiceError("invalid_input", "查询结果过大，请减少行数或字段。", reply.reason)
    }
    throw unavailable()
}

const preflights = new SqliteQueue()
export function prepareEmpty(fields: readonly ApiField[], query: CompiledQuery, signal?: AbortSignal): Promise<PreparedRead> {
    return preflights.run(() => run<PreparedRead>({ kind: "empty", fields, query }, signal), signal)
}

/** The public handle never accepts a path. Only this manager reserves private SQLite files. */
export class ApiSnapshots {
    readonly #directory: string
    readonly #queue = new SqliteQueue()
    #lease?: ReturnType<typeof reserveStage>
    #closed = false

    constructor(storage: Pick<Storage, "dataDir">) {
        this.#directory = storagePaths(realpathSync(storage.dataDir)).apiCacheDir
    }

    create(fields: readonly ApiField[]): ApiSnapshot {
        if (this.#closed) throw unavailable()
        this.#lease ??= reserveStage(this.#directory)
        const { stage } = this.#lease
        if (realpathSync(stage) !== stage) throw unavailable()
        const path = join(stage, randomUUID() + ".sqlite")
        closeSync(openSync(path, "wx", 0o600))
        return new Snapshot(path, fields.map(({ key, type }) => ({ key, type })), this.#queue)
    }

    recover() {
        if (!lstatSync(this.#directory, { throwIfNoEntry: false })?.isDirectory()) return
        for (const entry of readdirSync(this.#directory, { withFileTypes: true })) {
            if (!entry.isDirectory() || !entry.name.endsWith(".stage") || !uuidSchema.safeParse(entry.name.slice(0, -6)).success) continue
            const path = join(this.#directory, entry.name)
            if (path !== this.#lease?.stage) discardIdleStage(path)
        }
    }

    async close() {
        this.#closed = true
        await this.#queue.close()
        const lease = this.#lease
        if (lease) {
            this.#lease = undefined
            lease.owner.close()
            discardArtifact(lease.stage, true)
        }
    }
}

// A queued append can be cancelled before SQLite sees it. Once dispatched,
// a failed worker cannot prove whether the transaction committed.
export class SnapshotWriteSkipped extends ServiceError {}

export type ApiSnapshot = Snapshot

class Snapshot {
    #writing = Promise.resolve()
    #active = 0
    #disposed = false

    readonly #path: string

    constructor(path: string, private readonly fields: Columns, private readonly queue: SqliteQueue) {
        this.#path = path
    }

    private async use<T>(job: ApiSnapshotJob, signal?: AbortSignal, previous?: Promise<void>): Promise<T> {
        if (this.#disposed) throw unavailable()
        this.#active++
        let dispatched = false
        try {
            return await this.queue.run(async () => {
                if (previous) await previous
                if (signal?.aborted) throw unavailable()
                dispatched = true
                return run<T>(job, signal)
            }, signal)
        } catch (error) {
            if (!dispatched && job.kind === "append" && error instanceof ServiceError) {
                throw new SnapshotWriteSkipped(error.code, error.message, error.reason)
            }
            throw error
        } finally {
            this.#active--
            if (!this.#active && this.#disposed) this.dispose()
        }
    }

    append(start: number, rows: Row[], signal?: AbortSignal) {
        // Queue the request immediately so writes waiting their turn still count against the shared worker budget.
        const writing = this.use<void>({ kind: "append", fields: this.fields, start, rows, path: this.#path }, signal, this.#writing)
        this.#writing = Promise.allSettled([this.#writing, writing]).then(() => {})
        return writing
    }

    execute(query: CompiledQuery, signal?: AbortSignal, expectedFields?: readonly string[]) {
        return this.use<QueryRow[]>({ kind: "execute", query, path: this.#path, expectedFields }, signal)
    }

    dispose() {
        this.#disposed = true
        if (!this.#active) for (const suffix of ["", "-journal", "-wal", "-shm"]) discardArtifact(this.#path + suffix)
    }
}
