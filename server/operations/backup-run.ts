import { createHmac, randomUUID, timingSafeEqual } from "node:crypto"
import { lstatSync, mkdirSync, readdirSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { manifestSchema, signedManifestSchema, type Manifest } from "./schemas/backup.js"
import { storageVersion } from "../storage-format.js"
import { snapshotFilename, storagePaths } from "../storage-paths.js"
import { BackupError, databaseFile, existingDirectory, invalid, newFile, offline, requireDirectory, smallFile, withStage } from "./backup-files.js"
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
    if (Date.parse(data.created.at) > Date.now()) throw new BackupError("备份时间晚于当前时间，请核对系统时钟。")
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

function copyChecked(source: Paths, stage: Paths, key: Buffer, created: Manifest["created"], expected?: Manifest): Manifest {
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
    const result = manifestSchema.parse({ format: "shuriva-offline-v2", version: storageVersion, created, database, snapshots })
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

function transfer(operation: "create" | "verify" | "restore", source: Paths, stage: Paths, created?: Manifest["created"]) {
    const key = keyOf(source.keyPath)
    if (operation === "create" && lstatSync(join(source.dataDir, marker), { throwIfNoEntry: false })) invalid()
    const expected = operation === "create" ? undefined : readManifest(source, key)
    const data = copyChecked(source, stage, key, expected?.created ?? created ?? { at: new Date().toISOString() }, expected)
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
    return data
}

function trial(source: string, operation: "verify" | "restore") {
    return withStage(source, undefined, (input, stage) => transfer(operation, storagePaths(input), storagePaths(stage)))
}

function automaticName(created: Manifest["created"]) {
    if (!created.automaticId) invalid()
    return "shuriva-auto-" + created.at.replaceAll(":", "-") + "-" + created.automaticId
}

function automaticDirectory(input: string) {
    const root = existingDirectory(input)
    const names = readdirSync(root)
    // A dedicated root prevents accidentally publishing into an instance or an existing backup.
    const insideBackup = lstatSync(join(dirname(root), marker), { throwIfNoEntry: false })
    if (insideBackup || names.some(name => !/^shuriva-auto-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z-[a-f0-9-]{36}$/.test(name))) {
        throw new BackupError("请为自动备份单独准备目录，检查是否混入其他文件或遗留暂存目录。")
    }
    const latest = names.sort().at(-1)
    return { root, latest: latest && existingDirectory(join(root, latest)) }
}

function automaticBackup(input: string, directory: string) {
    const source = existingDirectory(input)
    const { root, latest } = automaticDirectory(directory)
    if (latest && !timingSafeEqual(keyOf(storagePaths(source).keyPath), keyOf(storagePaths(latest).keyPath))) {
        throw new BackupError("备份目录属于其他实例，请使用本实例的专用目录。")
    }
    const created = { at: new Date().toISOString(), automaticId: randomUUID() }
    const name = automaticName(created)
    const target = join(root, name)
    withStage(source, target, (input, stage) => transfer("create", storagePaths(input), storagePaths(stage), created))
    if (automaticName(trial(target, "verify").created) !== name) invalid()
    return "自动备份已创建并通过独立校验，目录名为 " + name
}

function checkLatest(directory: string, hours: string) {
    const maxAge = Number(hours) * 3_600_000
    if (!/^[1-9]\d*$/.test(hours) || !Number.isSafeInteger(maxAge)) throw new BackupError("最长备份间隔须为正整数小时。")
    const { latest } = automaticDirectory(directory)
    if (!latest) throw new BackupError("尚无自动备份，请先完成一次离线备份。")
    // Exercise the actual restore path, including revocation of old sessions, without publishing a new instance.
    const { created } = trial(latest, "restore")
    if (automaticName(created) !== basename(latest)) invalid()
    if (Date.now() - Date.parse(created.at) > maxAge) throw new BackupError("最近一次自动备份已过期，请重新离线备份。")
    return "最新自动备份试恢复通过且在有效期内，创建时间为 " + created.at
}

export function runBackup(args: string[]) {
    const [operation, source, target, flag] = args
    if (operation === "verify" && args.length === 2 && source) {
        trial(source, "verify")
        return "备份校验通过。"
    }
    if (operation === "check" && args.length === 3 && source && target) return checkLatest(source, target)
    if ((operation !== "create" && operation !== "restore" && operation !== "auto") || !source || !target || args.length > 4) {
        throw new BackupError("用法：create <实例目录> <备份目录> --offline | verify <备份目录> | restore <备份目录> <新实例目录> --offline | auto <实例目录> <备份根目录> --offline | check <备份根目录> <最长小时数>")
    }
    if (flag !== "--offline") offline()
    if (operation === "auto") return automaticBackup(source, target)
    withStage(source, target, (input, stage) => transfer(operation, storagePaths(input), storagePaths(stage)))
    return operation === "create" ? "备份已创建并校验，请妥善保管包含密钥的整个目录。" : "已恢复至新目录，旧登录会话已失效。"
}
