import { createHash } from "node:crypto"
import {
    closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync,
    realpathSync, renameSync, rmSync, writeFileSync, writeSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path"

export class BackupError extends Error {}
function unsafe(): never { throw new BackupError("目录或文件不安全。请使用完整的本地绝对路径，避开根目录、链接和嵌套目标。") }
function occupied(): never { throw new BackupError("目标必须不存在，并且父目录必须已存在。") }
export function invalid(): never { throw new BackupError("实例、密钥、快照或备份清单校验失败，请检查完整性及存储版本。") }
export function offline(): never { throw new BackupError("请先正常停止所有访问该实例的服务和任务，确认无未完成写入后再使用 --offline。") }

function localPath(input: string) {
    const root = parse(input).root
    if (!isAbsolute(input) || /^[/\\]{2}/.test(input) || process.platform === "win32" && !/^[A-Za-z]:[/\\]$/.test(root)) unsafe()
    const parts = input.slice(root.length).split(/[/\\]/)
    if (parts.some(p => p === "." || p === ".." || /[\p{Cc}:*?"<>|]|[. ]$/u.test(p) ||
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))) unsafe()
    const path = resolve(input)
    if (path === root || dirname(path) === path) unsafe()
    return path
}

function nested(outer: string, path: string) {
    const part = relative(outer, path)
    return !isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep)
}

export function requireDirectory(path: string) {
    for (let current = path; dirname(current) !== current; current = dirname(current)) {
        const stat = lstatSync(current, { throwIfNoEntry: false })
        if (!stat?.isDirectory() || stat.isSymbolicLink()) unsafe()
    }
    if (relative(path, realpathSync.native(path)) !== "") unsafe()
}

function ensureAbsent(path: string) {
    if (lstatSync(path, { throwIfNoEntry: false })) occupied()
}

export function existingDirectory(input: string) {
    const source = localPath(input)
    requireDirectory(source)
    return source
}

/** Publish only a fully checked sibling directory. No deletion or move ever targets an input path. */
export function withStage<T>(input: string, output: string | undefined, run: (source: string, stage: string) => T) {
    const source = existingDirectory(input)
    const target = output === undefined ? undefined : localPath(output)
    const parent = target ? dirname(target) : realpathSync(tmpdir())
    if (nested(source, parent) || target && nested(target, source)) unsafe()
    if (!lstatSync(parent, { throwIfNoEntry: false })) occupied()
    requireDirectory(parent)
    if (target) ensureAbsent(target)
    const stage = mkdtempSync(join(parent, ".shuriva-stage-"))
    const identity = lstatSync(stage)
    let published = false
    const guard = () => {
        requireDirectory(stage)
        const current = lstatSync(stage)
        if (dirname(stage) !== parent || identity.dev !== current.dev || identity.ino !== current.ino) unsafe()
    }
    try {
        const result = run(source, stage)
        if (target) {
            guard()
            ensureAbsent(target)
            renameSync(stage, target)
            published = true
        }
        return result
    } finally {
        if (!published) {
            guard()
            rmSync(stage, { recursive: true, maxRetries: 3 })
        }
    }
}

function regular(path: string) {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || !stat.size) invalid()
    return stat
}

export function smallFile(path: string, limit: number) {
    if (regular(path).size > limit) invalid()
    const content = readFileSync(path)
    if (content.length > limit) invalid()
    return content
}

export function newFile(path: string, data: Buffer | string) {
    writeFileSync(path, data, { flag: "wx", mode: 0o600, flush: true })
}

export function assertClosed(path: string) {
    for (const suffix of ["-wal", "-shm", "-journal"]) {
        if (lstatSync(path + suffix, { throwIfNoEntry: false })) offline()
    }
}

// Source databases are read only as ordinary files. Even a read-only SQLite handle can create WAL sidecars.
export function databaseFile(path: string, destination?: string) {
    assertClosed(path)
    const file = regular(path)
    const reader = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    let writer: number | undefined
    try {
        const opened = fstatSync(reader)
        if (opened.dev !== file.dev || opened.ino !== file.ino || !opened.isFile()) unsafe()
        if (destination) writer = openSync(destination, "wx", 0o600)
        const hash = createHash("sha256")
        const buffer = Buffer.allocUnsafe(512 * 1024)
        for (let done = 0; done < file.size;) {
            const length = readSync(reader, buffer, 0, Math.min(buffer.length, file.size - done), null)
            if (!length) invalid()
            hash.update(buffer.subarray(0, length))
            if (writer !== undefined && writeSync(writer, buffer, 0, length) !== length) invalid()
            done += length
        }
        if (writer !== undefined) fsyncSync(writer)
        const after = regular(path)
        if (file.size !== after.size || file.ino !== after.ino || file.mtimeMs !== after.mtimeMs) offline()
        assertClosed(path)
        return { bytes: file.size, sha256: hash.digest("hex") }
    } finally {
        closeSync(reader)
        if (writer !== undefined) closeSync(writer)
    }
}
