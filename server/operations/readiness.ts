import { readFileSync } from "node:fs"
import { storageKeyMarker, storageVersion } from "../storage-format.js"
import type { ReadableStorage } from "../storage.js"

const manifest = new URL(import.meta.url.endsWith(".ts") ? "../../package.json" : "../../../package.json", import.meta.url)
export const releaseVersion: string = JSON.parse(readFileSync(manifest, "utf8")).version
if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(releaseVersion)) throw new Error("Missing release version")

export function instanceState(storage: ReadableStorage) {
    const db = storage.db
    const version = db.pragma("user_version", { simple: true }) as number
    if (!Number.isInteger(version) || version < 0) throw new Error("Instance unavailable")
    const release = { release: releaseVersion, requiredStorage: storageVersion, storage: version }
    if (version !== storageVersion) return { ...release, status: version > storageVersion ? "newer" : "upgrade-required" }
    const marker = db.prepare<[string], { value: string }>("SELECT value FROM settings WHERE key=?").get(storageKeyMarker)
    if (!marker || storage.open(marker.value) !== storageKeyMarker) throw new Error("Instance unavailable")
    const initialized = db.prepare("SELECT 1 FROM admin WHERE id=1 AND length(trim(username))>0 AND length(trim(password_hash))>0").get()
    return { ...release, status: initialized ? "ready" : "admin-required" }
}
