import { isAbsolute } from "node:path"
import { readOfflineInstance } from "./read-instance.js"
import { instanceState, releaseVersion } from "./readiness.js"

const directory = process.argv[2]
if (!directory || !isAbsolute(directory) || process.argv.length !== 3) {
    console.error("请指定一个实例目录的绝对路径。")
    process.exitCode = 1
} else {
    try {
        const report = readOfflineInstance(directory, instanceState)
        console.log(JSON.stringify(report))
        if (report.status !== "ready") process.exitCode = 2
    } catch {
        console.error(JSON.stringify({ release: releaseVersion, status: "unavailable" }))
        process.exitCode = 1
    }
}
