import { existsSync } from "node:fs"
import Database from "better-sqlite3"
import { storagePaths } from "../storage-paths.js"
import { openStorageReadOnly, type ReadableStorage } from "../storage.js"
import { SecretCodec } from "../secrets.js"
import { databaseFile, smallFile, withStage } from "./backup-files.js"

/** Synchronous inspection only. Opening an idle WAL database can create sidecars even in read-only mode. */
export function readOfflineInstance<T>(directory: string, read: (storage: ReadableStorage) => T) {
    return withStage(directory, undefined, (source, stage) => {
        const original = storagePaths(source)
        const copy = storagePaths(stage)
        databaseFile(original.dbPath, copy.dbPath)
        const codec = new SecretCodec(smallFile(original.keyPath, 32))
        const db = new Database(copy.dbPath, { readonly: true, fileMustExist: true, timeout: 0 })
        try {
            db.pragma("trusted_schema = OFF")
            return read({ db, open: codec.open.bind(codec) })
        } finally { db.close() }
    })
}

/** A live instance must be read via SQLite so committed WAL entries are included. */
export function readInstanceConfiguration<T>(directory: string, read: (storage: ReadableStorage) => T) {
    const { dataDir, dbPath } = storagePaths(directory)
    if (!existsSync(dbPath + "-wal") || !existsSync(dbPath + "-shm")) return readOfflineInstance(dataDir, read)
    const storage = openStorageReadOnly(dataDir)
    try {
        storage.db.pragma("trusted_schema = OFF")
        return storage.db.transaction(() => read(storage))()
    } finally { storage.close() }
}
