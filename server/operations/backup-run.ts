import { createHmac, timingSafeEqual } from "node:crypto"
import { lstatSync, mkdirSync, readdirSync } from "node:fs"
import { basename, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { manifestSchema, signedManifestSchema, type Manifest } from "./schemas/backup.js"
import { storageVersion } from "../storage-format.js"
import { snapshotFilename, storagePaths } from "../storage-paths.js"
import { BackupError, databaseFile, invalid, newFile, offline, requireDirectory, smallFile, withStage } from "./backup-files.js"
import { inspectInstance, inspectSnapshot, revokeRestoredSessions } from "./backup-state.js"

type Paths = ReturnType<typeof storagePaths>
const marker = "shuriva-backup.json"

function sign(data: Manifest, key: Buffer) {
    return createHmac("sha256", key).update("shuriva-backup\0").update(JSON.stringify(data)).digest("hex")
}

function keyOf(path: string) {
    const key = smallFile(path, 32)
    if (key.length !== 32) invalid()
    return key
}

function readManifest(source: Paths, key: Buffer) {
    const json = smallFile(join(source.dataDir, marker), 8 * 1024 * 1024)
    const { manifest: data, signature } = signedManifestSchema.parse(JSON.parse(json.toString("utf8")))
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(sign(data, key)))) invalid()
    const root = [marker, basename(source.keyPath), basename(source.dbPath), basename(source.snapshotsDir)]
    if (!isDeepStrictEqual(readdirSync(source.dataDir).sort(), root.sort())) invalid()
    requireDirectory(source.snapshotsDir)
    const expected = data.snapshots.map(item => snapshotFilename(item.id))
    if (!isDeepStrictEqual(readdirSync(source.snapshotsDir).sort(), expected.sort())) invalid()
    return data
}

function idleSnapshots(path: string, required: boolean) {
    if (required || lstatSync(path, { throwIfNoEntry: false })) {
        requireDirectory(path)
        if (readdirSync(path).some(name => name.endsWith(".stage"))) offline()
    }
}

function copyChecked(source: Paths, stage: Paths, key: Buffer, expected?: Manifest): Manifest {
    newFile(stage.keyPath, key)
    const database = databaseFile(source.dbPath, stage.dbPath)
    if (expected && !isDeepStrictEqual(expected.database, database)) invalid()
    const ids = inspectInstance(stage.dbPath, key)
    if (expected && !isDeepStrictEqual(expected.snapshots.map(s => s.id), ids)) invalid()
    idleSnapshots(source.snapshotsDir, !!ids.length)
    mkdirSync(stage.snapshotsDir, { mode: 0o700 })
    const snapshots = ids.map((id, i) => {
        const name = snapshotFilename(id)
        const path = join(stage.snapshotsDir, name)
        const copied = databaseFile(join(source.snapshotsDir, name), path)
        const known = expected?.snapshots[i]
        if (known && (known.bytes !== copied.bytes || known.sha256 !== copied.sha256)) invalid()
        const revision = inspectSnapshot(path)
        return { ...copied, id, revision }
    })
    const result = manifestSchema.parse({ format: "shuriva-offline-v1", version: storageVersion, database, snapshots })
    if (expected && !isDeepStrictEqual(expected, result)) invalid()
    return result
}

function compareFiles(paths: Paths, data: Manifest, key: Buffer) {
    requireDirectory(paths.dataDir)
    idleSnapshots(paths.snapshotsDir, !!data.snapshots.length)
    for (const { id, revision: _revision, ...proof } of data.snapshots) {
        if (!isDeepStrictEqual(databaseFile(join(paths.snapshotsDir, snapshotFilename(id))), proof)) invalid()
    }
    if (!isDeepStrictEqual(databaseFile(paths.dbPath), data.database) || !timingSafeEqual(keyOf(paths.keyPath), key)) invalid()
}

function transfer(operation: string, source: Paths, stage: Paths) {
    const key = keyOf(source.keyPath)
    if (operation === "create" && lstatSync(join(source.dataDir, marker), { throwIfNoEntry: false })) invalid()
    const expected = operation === "create" ? undefined : readManifest(source, key)
    const data = copyChecked(source, stage, key, expected)
    compareFiles(stage, data, key)
    compareFiles(source, data, key)
    if (expected && !isDeepStrictEqual(readManifest(source, key), data)) invalid()
    if (operation === "create") {
        newFile(join(stage.dataDir, marker), JSON.stringify({ manifest: data, signature: sign(data, key) }))
        readManifest(stage, key)
    } else if (operation === "restore") {
        revokeRestoredSessions(stage.dbPath)
        if (!isDeepStrictEqual(inspectInstance(stage.dbPath, key), data.snapshots.map(s => s.id))) invalid()
    }
}

export function runBackup(args: string[]) {
    const [operation, source, target, flag] = args
    if (operation === "verify" && args.length === 2 && source) {
        withStage(source, undefined, (input, stage) => transfer(operation, storagePaths(input), storagePaths(stage)))
        return "备份校验通过。"
    }
    if ((operation !== "create" && operation !== "restore") || !source || !target || args.length > 4) {
        throw new BackupError("用法：create <实例目录> <备份目录> --offline | verify <备份目录> | restore <备份目录> <新实例目录> --offline")
    }
    if (flag !== "--offline") offline()
    withStage(source, target, (input, stage) => transfer(operation, storagePaths(input), storagePaths(stage)))
    return operation === "create" ? "备份已创建并校验，请妥善保管包含密钥的整个目录。" : "已恢复至新目录，旧登录会话已失效。"
}
