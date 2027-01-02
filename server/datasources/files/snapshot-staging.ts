import Database from "better-sqlite3"
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, rmSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { uuidSchema } from "../../../shared/schemas/identifiers.js"
import type { DatasourceCatalog } from "../catalog.js"

type CatalogWriter = Pick<DatasourceCatalog, "write">

class StagedSnapshot {
    readonly path: string
    readonly #directory: string
    readonly #destination: string
    readonly #lease: Database.Database
    readonly #catalog: CatalogWriter

    constructor(directory: string, destination: string, lease: Database.Database, catalog: CatalogWriter) {
        this.#directory = directory
        this.path = join(directory, "snapshot.sqlite")
        this.#destination = destination
        this.#lease = lease
        this.#catalog = catalog
    }

    /** Called inside the catalog write transaction that authorizes publication. */
    publish(): void {
        renameSync(this.path, this.#destination)
    }

    discard(): void {
        // An abandoned stage must be recoverable even if the catalog write lock is busy.
        if (this.#lease.open) this.#lease.close()
        this.#catalog.write(() => discardArtifact(this.#directory, true))
    }
}

/** Retain temporarily inaccessible artifacts for the next recovery pass. */
export function discardArtifact(path: string, recursive = false) {
    try {
        rmSync(path, { force: true, recursive })
    } catch (error) {
        if (!["EACCES", "EPERM", "EBUSY", "ENOTEMPTY", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error
    }
}

function stageIsIdle(path: string) {
    const lease = join(path, "lease")
    try {
        const file = lstatSync(lease)
        if (!file.isFile() || file.nlink !== 1) return false
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT"
    }
    let probe: Database.Database | undefined
    try {
        probe = new Database(lease, { fileMustExist: true, timeout: 0 })
        probe.exec("BEGIN EXCLUSIVE")
        return true
    } catch (error) {
        // A lease which cannot be inspected may still belong to a live uploader.
        if (error instanceof Database.SqliteError) return false
        throw error
    } finally {
        probe?.close()
    }
}

/** Private staging directories stay leased across asynchronous worker jobs. */
export function reserveStage(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    if (!lstatSync(directory).isDirectory()) throw new Error("Invalid snapshot directory")
    const stage = join(directory, randomUUID() + ".stage")
    mkdirSync(stage, { mode: 0o700 })
    const lease = join(stage, "lease")
    let owner: Database.Database | undefined
    try {
        closeSync(openSync(lease, "wx", 0o600))
        owner = new Database(lease, { fileMustExist: true, timeout: 0 })
        owner.exec("BEGIN EXCLUSIVE")
        return { stage, owner }
    } catch (error) {
        owner?.close()
        discardArtifact(stage, true)
        throw error
    }
}

export function discardIdleStage(path: string) {
    if (stageIsIdle(path)) discardArtifact(path, true)
}

/** Creation, publication and recovery share the catalog write lock. The OS releases this separate stage lock if its uploader exits. */
export class SnapshotStaging {
    readonly #directory: string
    readonly #catalog: CatalogWriter

    constructor(directory: string, catalog: CatalogWriter) {
        this.#directory = directory
        this.#catalog = catalog
    }

    reserve(destination: string) {
        return this.#catalog.write(() => {
            const { stage, owner } = reserveStage(this.#directory)
            try {
                const snapshot = new StagedSnapshot(stage, destination, owner, this.#catalog)
                closeSync(openSync(snapshot.path, "wx", 0o600))
                return snapshot
            } catch (error) {
                owner.close()
                discardArtifact(stage, true)
                throw error
            }
        })
    }

    recover(isRegistered: (id: string) => boolean) {
        this.#catalog.write(() => {
            let entries
            try {
                entries = readdirSync(this.#directory, { withFileTypes: true })
            } catch (error) {
                if (["ENOENT", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return
                throw error
            }
            for (const entry of entries) {
                const match = /^(.+)\.(sqlite|stage)$/.exec(entry.name)
                if (!match || !uuidSchema.safeParse(match[1]).success) continue
                const path = join(this.#directory, entry.name)
                if (match[2] === "sqlite") {
                    if (entry.isFile() && !isRegistered(match[1]!)) discardArtifact(path)
                    continue
                }
                if (entry.isDirectory()) {
                    discardIdleStage(path)
                } else if (entry.isFile()) {
                    // Earlier snapshots had one staging file and no accompanying lease.
                    discardArtifact(path)
                }
            }
        })
    }
}
