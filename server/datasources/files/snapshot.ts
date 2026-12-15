import Database from "better-sqlite3"
import { rmSync } from "node:fs"
import { SnapshotStaging } from "./snapshot-staging.js"
import type { DatasourceCatalog } from "../catalog.js"
import { join } from "node:path"
import { Worker } from "node:worker_threads"
import { uuidSchema } from "../../../shared/schemas/identifiers.js"
import { ServiceError, type ServiceErrorCode } from "../../errors.js"
import { storagePaths } from "../../storage-paths.js"
import type { Storage } from "../../storage.js"
import type { FileRelationMapping, FileRelationStats, FileSelection } from "../../../shared/schemas/file-import.js"
import type { ImportTable } from "./parser.js"

export function fileDatasourcePath(storage: Pick<Storage, "dataDir">, id: string): string {
    return join(storagePaths(storage.dataDir).snapshotsDir, uuidSchema.parse(id) + ".sqlite")
}

export type SnapshotJob =
    | {
          kind: "prepare"
          path: string
          stage: string
          tables: ImportTable[]
          selections: FileSelection[]
          revision: number
          relations: readonly FileRelationMapping[]
      }
    | { kind: "validate"; path: string; relations: readonly FileRelationMapping[] }
    | { kind: "preview"; path: string; relation: FileRelationMapping }

const MAX_SNAPSHOT_WORKERS = 2
type SnapshotReply<T> = { result: T } | { error: { code: ServiceErrorCode; message: string; reason?: string } }

function runSnapshotJob<T>(job: SnapshotJob): Promise<T> {
    const file = import.meta.url.endsWith(".ts") ? "./snapshot-worker.ts" : "./snapshot-worker.js"
    return new Promise((resolve, reject) => {
        const worker = new Worker(new URL(file, import.meta.url), { workerData: job })
        let reply: SnapshotReply<T> | undefined
        let failure: ServiceError | undefined
        const stop = (message: string) => {
            if (failure) return
            failure = new ServiceError("unavailable", message)
            void worker.terminate()
        }
        const timer = setTimeout(() => stop("文件处理超时，请稍后重试。"), 30_000)
        worker.once("message", (message: SnapshotReply<T>) => { reply = message })
        worker.once("error", () => stop("文件处理进程中断，请重试。"))
        // A reply can precede thread exit. Keep the slot and staging lease until all file handles are closed.
        worker.once("exit", (code) => {
            clearTimeout(timer)
            if (failure) reject(failure)
            else if (code !== 0 || !reply) reject(new ServiceError("unavailable", "文件处理进程已退出，请重试。"))
            else if ("result" in reply) resolve(reply.result)
            else reject(new ServiceError(reply.error.code, reply.error.message, reply.error.reason))
        })
    })
}

type PreparedSnapshot = {
    publish(): void
    discard(): void
}

export class FileSnapshots {
    readonly #storage: Pick<Storage, "dataDir">
    readonly #staging: SnapshotStaging
    readonly #active = new Set<Promise<unknown>>()
    #shutdown?: Promise<void>

    constructor(storage: Pick<Storage, "dataDir">, catalog: Pick<DatasourceCatalog, "write" | "getPublic">) {
        this.#storage = storage
        this.#staging = new SnapshotStaging(storagePaths(storage.dataDir).snapshotsDir, catalog)
        this.#staging.recover((id) => catalog.getPublic(id)?.engine === "file")
    }

    close() {
        this.#shutdown ??= Promise.allSettled(this.#active).then(() => undefined)
        return this.#shutdown
    }

    // Reject excess work before reserving a stage. Queuing would retain full parsed uploads.
    private async run<T>(start: () => Promise<T>): Promise<T> {
        if (this.#shutdown) throw new ServiceError("unavailable", "文件处理服务已关闭。")
        if (this.#active.size >= MAX_SNAPSHOT_WORKERS)
            throw new ServiceError("rate_limited", "正在处理其他文件，请稍后重试。")
        const task = Promise.resolve().then(start)
        this.#active.add(task)
        try {
            return await task
        } finally {
            this.#active.delete(task)
        }
    }

    private path(id: string) {
        return fileDatasourcePath(this.#storage, id)
    }

    prepare(
        id: string,
        tables: ImportTable[],
        selections: FileSelection[],
        revision: number,
        relations: readonly FileRelationMapping[],
    ): Promise<PreparedSnapshot> {
        return this.run(async () => {
            const destination = this.path(id)
            const stage = this.#staging.reserve(destination)
            try {
                await runSnapshotJob({ kind: "prepare", path: destination, stage: stage.path, tables, selections, revision, relations })
                return stage
            } catch (error) {
                stage.discard()
                throw error
            }
        })
    }

    remove(id: string) { rmSync(this.path(id), { force: true }) }

    revision(id: string) {
        const db = new Database(this.path(id), { readonly: true, fileMustExist: true })
        try {
            return db.pragma("user_version", { simple: true }) as number
        } finally {
            db.close()
        }
    }

    validateRelations(id: string, relations: readonly FileRelationMapping[]) {
        return this.run(() => runSnapshotJob<void>({ kind: "validate", path: this.path(id), relations }))
    }

    previewRelation(id: string, relation: FileRelationMapping) {
        return this.run(() => runSnapshotJob<FileRelationStats>({ kind: "preview", path: this.path(id), relation }))
    }
}
