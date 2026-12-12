import { resolve } from "node:path"

export function storagePaths(directory: string) {
    const dataDir = resolve(directory)
    return {
        dataDir,
        dbPath: resolve(dataDir, "shuriva.sqlite"),
        keyPath: resolve(dataDir, "master.key"),
        snapshotsDir: resolve(dataDir, "file-sources"),
    }
}
