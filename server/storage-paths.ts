import { resolve } from "node:path"
import { uuidSchema } from "../shared/schemas/identifiers.js"

export function snapshotFilename(id: string) {
    return uuidSchema.parse(id) + ".sqlite"
}

export function storagePaths(directory: string) {
    const dataDir = resolve(directory)
    return {
        dataDir,
        dbPath: resolve(dataDir, "shuriva.sqlite"),
        tracePath: resolve(dataDir, "assistant-traces.sqlite"),
        keyPath: resolve(dataDir, "master.key"),
        snapshotsDir: resolve(dataDir, "file-sources"),
        apiCacheDir: resolve(dataDir, "api-cache"),
    }
}
