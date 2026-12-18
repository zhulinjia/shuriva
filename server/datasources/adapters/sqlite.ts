import { existsSync, readdirSync, realpathSync, statSync, type BigIntStats } from "node:fs"
import { basename, isAbsolute, resolve, sep } from "node:path"
import { storagePaths } from "../../storage-paths.js"
import { ServiceError } from "../../errors.js"
import { Worker } from "node:worker_threads"
import type { Storage } from "../../storage.js"
import type { SchemaRead } from "../../../shared/schemas/datasource-metadata.js"
import type { CompiledQuery, Datasource, QueryRow } from "../contracts.js"
import { fileDatasourcePath } from "../files/snapshot.js"

export type SqliteJob =
    | { path: string; operation: "schema"; detailed: boolean }
    | { path: string; operation: "query"; sql: string; parameters: (string | number | null)[]; resultBudget?: CompiledQuery["resultBudget"] }

type WorkerReply<T> = { result: T } | { error: true; reason?: string }

type SqliteSource = Extract<Datasource, { engine: "sqlite" | "file" }>

type FileIdentity = Pick<BigIntStats, "dev" | "ino">

// NTFS file IDs can exceed Number.MAX_SAFE_INTEGER even for two files in the same directory.
export function sameSqliteFile(left: FileIdentity, right: FileIdentity) {
    return left.ino !== 0n && left.dev === right.dev && left.ino === right.ino
}

/** Keep application metadata and imported snapshots outside user-supplied SQLite connections. */
export function resolveDatasourcePath(source: SqliteSource, storage: Pick<Storage, "dataDir">): string {
    const path = source.engine === "file" ? fileDatasourcePath(storage, source.id) : source.config.path
    if (!isAbsolute(path)) throw new ServiceError("conflict", "SQLite 连接配置无效，已登记的文件路径必须为绝对路径。", "sqlite_invalid_path")
    const file = realpathSync(path)
    const fileStat = statSync(file, { bigint: true })
    const { dbPath, keyPath, snapshotsDir: managedDir } = storagePaths(realpathSync(storage.dataDir))
    const protectedPaths = [dbPath, dbPath + "-wal", dbPath + "-shm", dbPath + "-journal", keyPath]
    if (source.engine === "file") {
        const expected = resolve(managedDir, basename(path))
        if (file !== expected) throw new Error("Invalid file datasource path")
    } else {
        if (file.toLowerCase().startsWith(managedDir.toLowerCase() + sep)) throw new Error("Managed file datasource")
        if (fileStat.nlink > 1n && existsSync(managedDir)) {
            for (const entry of readdirSync(managedDir, { recursive: true, encoding: "utf8" })) protectedPaths.push(resolve(managedDir, entry))
        }
    }

    for (const protectedPath of protectedPaths) {
        try {
            const protectedFile = realpathSync(protectedPath)
            const protectedStat = statSync(protectedFile, { bigint: true })
            const samePath = file.toLowerCase() === protectedFile.toLowerCase()
            if (samePath || sameSqliteFile(fileStat, protectedStat)) throw new Error("Application metadata cannot be used as a datasource")
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
            throw error
        }
    }
    return file
}

function runWorker<T>(job: SqliteJob, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted()
    const workerFile = import.meta.url.endsWith(".ts") ? "./sqlite-worker.ts" : "./sqlite-worker.js"
    return new Promise((resolveJob, reject) => {
        const worker = new Worker(new URL(workerFile, import.meta.url), { workerData: job })
        let reply: WorkerReply<T> | undefined
        let stopped = false
        const stop = () => {
            if (stopped) return
            stopped = true
            void worker.terminate()
        }
        const timeout = setTimeout(stop, 7000)
        signal?.addEventListener("abort", stop, { once: true })

        worker.once("message", (message: WorkerReply<T>) => { reply = message })
        worker.once("error", stop)
        // Both a reply and a request to terminate can precede actual thread and file cleanup.
        worker.once("exit", (code) => {
            clearTimeout(timeout)
            signal?.removeEventListener("abort", stop)
            if (stopped || code !== 0 || !reply) reject(new Error("SQLite operation failed"))
            else if ("result" in reply) resolveJob(reply.result)
            else if (reply.reason === "query_result_too_large") {
                reject(new ServiceError("invalid_input", "查询结果过大，请减少行数或字段。", reply.reason))
            } else reject(new Error("SQLite operation failed"))
        })
    })
}

export function describeSqlite(source: SqliteSource, storage: Pick<Storage, "dataDir">, detailed = true, signal?: AbortSignal): Promise<SchemaRead> {
    return runWorker({ operation: "schema", path: resolveDatasourcePath(source, storage), detailed }, signal)
}

export function executeSqlite(source: SqliteSource, query: CompiledQuery, storage: Pick<Storage, "dataDir">, signal?: AbortSignal): Promise<QueryRow[]> {
    return runWorker({
        operation: "query",
        path: resolveDatasourcePath(source, storage),
        sql: query.sql,
        resultBudget: query.resultBudget,
        parameters: query.parameters.map((value) => (typeof value === "boolean" ? Number(value) : value)),
    }, signal)
}
