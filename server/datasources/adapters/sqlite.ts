import { existsSync, readdirSync, realpathSync, statSync, type BigIntStats } from "node:fs"
import { basename, isAbsolute, resolve, sep } from "node:path"
import { storagePaths } from "../../storage-paths.js"
import { ServiceError } from "../../errors.js"
import { sqliteProcess } from "../sqlite-process.js"
import type { Storage } from "../../storage.js"
import type { SchemaRead } from "../../../shared/schemas/datasource-metadata.js"
import type { CompiledQuery, Datasource, PreparedRead, QueryRow } from "../contracts.js"
import { fileDatasourcePath } from "../files/snapshot.js"

export type SqliteJob =
    | { path: string; operation: "schema"; detailed: boolean }
    | { path: string; operation: "prepare"; sql: string; parameters: (string | number | null)[] }
    | { path: string; operation: "query"; sql: string; parameters: (string | number | null)[]; resultBudget?: CompiledQuery["resultBudget"] }

type WorkerReply<T> = { result: T } | { error: true; reason?: string; diagnostic?: string }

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
    const { dbPath, tracePath, keyPath, snapshotsDir: managedDir } = storagePaths(realpathSync(storage.dataDir))
    const protectedPaths = [keyPath, ...[dbPath, tracePath].flatMap(base => [base, base + "-wal", base + "-shm", base + "-journal"])]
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

async function runWorker<T>(job: SqliteJob, signal?: AbortSignal): Promise<T> {
    const file = import.meta.url.endsWith(".ts") ? "./sqlite-worker.ts" : "./sqlite-worker.js"
    const reply = await sqliteProcess<WorkerReply<T>>(new URL(file, import.meta.url), job, { signal, timeout: 7000 })
    if ("result" in reply) return reply.result
    if (job.operation === "prepare" && reply.reason === "sql_invalid" && reply.diagnostic) {
        throw new ServiceError("invalid_input", reply.diagnostic, "sql_invalid")
    }
    if (reply.reason === "query_result_too_large") {
        throw new ServiceError("invalid_input", "查询结果过大，请减少行数或字段。", reply.reason)
    }
    throw new Error("SQLite operation failed")
}

export function describeSqlite(source: SqliteSource, storage: Pick<Storage, "dataDir">, detailed = true, signal?: AbortSignal): Promise<SchemaRead> {
    return runWorker({ operation: "schema", path: resolveDatasourcePath(source, storage), detailed }, signal)
}

export function prepareSqlite(source: SqliteSource, query: CompiledQuery, storage: Pick<Storage, "dataDir">, signal?: AbortSignal): Promise<PreparedRead> {
    return runWorker({
        operation: "prepare", path: resolveDatasourcePath(source, storage), sql: query.sql,
        parameters: query.parameters.map(value => typeof value === "boolean" ? Number(value) : value),
    }, signal)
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
