import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createApplication } from "../dist-server/server/application.js"
import { createStorage } from "../dist-server/server/storage.js"
import { workspaceDocumentSchema } from "../dist-server/shared/schemas/workspace.js"

// Exercise the compiled parser, snapshot and query worker URLs without tsx or a live instance.
const directory = mkdtempSync(join(tmpdir(), "shuriva-build-check-"))
try {
    const storage = createStorage(directory)
    try {
        const { sources, fileImports, workspaces } = createApplication(storage)
        try {
            const { id } = await fileImports.create({
                name: "Sample",
                files: [{ name: "orders.csv", content: Buffer.from("id\n1\n2\n").toString("base64") }],
                tables: [{ fileIndex: 0, sheet: "orders", table: "orders", mode: "add" }],
            })
            const saved = await workspaces.create(workspaceDocumentSchema.parse({
                version: 2, title: "Orders",
                queries: [{ id: "orders", datasourceId: id, table: "orders", fields: ["id"] }],
                components: [{ type: "count", id: "counter", title: "Total", queryId: "orders" }],
            }))
            assert.deepEqual(await workspaces.query(saved.id, saved.revision, "counter"), [{ count: 2 }])
            console.log("Compiled server imported a CSV and counted both records.")
        } finally {
            await sources.close()
        }
    } finally {
        storage.close()
    }
} finally {
    rmSync(directory, { recursive: true, force: true })
}
