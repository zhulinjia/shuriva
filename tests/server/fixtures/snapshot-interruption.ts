import { createApplication } from "../../../server/application.js"
import { createStorage } from "../../../server/storage.js"
import { DatasourceCatalog } from "../../../server/datasources/catalog.js"
import { FileSnapshots } from "../../../server/datasources/files/snapshot.js"
import { parseFiles } from "../../../server/datasources/files/parser.js"

const [directory, id, phase] = process.argv.slice(2)
if (!directory || !id || !process.send) throw new Error("Invalid child fixture")
const storage = createStorage(directory)
const files = [{ name: "report.csv", content: Buffer.from("id\n1\n").toString("base64") }]
const tables = [{ fileIndex: 0, sheet: "report", table: "report", mode: "add" as const }]
if (phase === "prepared") {
    const snapshots = new FileSnapshots(storage, new DatasourceCatalog(storage))
    const parsed = await parseFiles(files, false)
    await snapshots.prepare(id, parsed.tables, tables, 0, [])
    process.send("prepared")
    process.on("message", () => {})
} else {
    const { fileImports } = createApplication(storage)
    await fileImports.create(
        { name: "report", files, tables },
        {
            replay: () => undefined,
            complete(result) {
                process.kill(process.pid, "SIGKILL")
                return result
            },
        },
    )
}
