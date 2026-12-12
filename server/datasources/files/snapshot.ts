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

function runSnapshotJob<T>(job: SnapshotJob): Promise<T> {
    const file = import.meta.url.endsWith(".ts") ? "./snapshot-worker.ts" : "./snapshot-worker.js"
    return new Promise((resolve, reject) => {
        const worker = new Worker(new URL(file, import.meta.url), { workerData: job })
        const timer = setTimeout(() => {
            void worker.terminate().then(() => reject(new ServiceError("unavailable", "文件处理超时，请稍后重试。")))
        }, 30_000)
        worker.once("message", (reply: { result: T } | { error: { code: ServiceErrorCode; message: string; reason?: string } }) => {
            clearTimeout(timer)
            if ("result" in reply) resolve(reply.result)
            else reject(new ServiceError(reply.error.code, reply.error.message, reply.error.reason))
        })
        worker.once("error", () => reject(new ServiceError("unavailable", "文件处理进程中断，请重试。")))
        worker.once("exit", () => {
            clearTimeout(timer)
            reject(new ServiceError("unavailable", "文件处理进程已退出，请重试。"))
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

    constructor(storage: Pick<Storage, "dataDir">, catalog: Pick<DatasourceCatalog, "write" | "getPublic">) {
        this.#storage = storage
        this.#staging = new SnapshotStaging(storagePaths(storage.dataDir).snapshotsDir, catalog)
        this.#staging.recover((id) => catalog.getPublic(id)?.engine === "file")
    }

    private path(id: string) {
        return fileDatasourcePath(this.#storage, id)
    }

    async prepare(
        id: string,
        tables: ImportTable[],
        selections: FileSelection[],
        revision: number,
        relations: readonly FileRelationMapping[],
    ): Promise<PreparedSnapshot> {
        const destination = this.path(id)
        const stage = this.#staging.reserve(destination)
        try {
            await runSnapshotJob({ kind: "prepare", path: destination, stage: stage.path, tables, selections, revision, relations })
            return stage
        } catch (error) {
            stage.discard()
            throw error
        }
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
        return runSnapshotJob<void>({ kind: "validate", path: this.path(id), relations })
    }

    previewRelation(id: string, relation: FileRelationMapping) {
        return runSnapshotJob<FileRelationStats>({ kind: "preview", path: this.path(id), relation })
    }
}
