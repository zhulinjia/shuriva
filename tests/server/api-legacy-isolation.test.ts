import { queryOperation } from "../../shared/schemas/workspace-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { ReadActionCatalog } from "../../server/actions/read-catalog.js"
import { SourceAccess } from "../../server/datasources/adapters/source-access.js"
import type { Datasource, TableInfo } from "../../server/datasources/contracts.js"
import { queryDialect } from "../../server/datasources/dialects/sql.js"
import { compileQuery } from "../../server/datasources/query.js"
import { querySchema } from "../../shared/schemas/workspace-query.js"
import { listWorkspaceCapabilities } from "../../server/ai/tools/list-workspace-capabilities.js"
import { supportsLookup } from "../../server/datasources/query-relations.js"
import { compileDataset } from "../../server/datasources/sql/select.js"
import { bindWrite } from "../../server/datasources/sql/write-plan.js"

const id = randomUUID()
const tables: TableInfo[] = ["users", "customers"].map(name => ({
    name, kind: "table", columns: [{ name: "id", primaryKeyPosition: 1, nullable: false, type: "integer" }],
}))
const relations = [{ id: randomUUID(), source: "user" as const, fromTable: "users", toTable: "customers",
    mappings: [{ from: "id", to: "id" }] }]

test("an API binding cannot be replayed as a database query against a matching table", () => {
    const query = querySchema.parse({ id: "list", datasourceId: id, operation: queryOperation, table: "users", fields: ["id"], api: { revision: "a".repeat(64) } })
    assert.throws(() => compileQuery({ id, name: "database", engine: "sqlite", config: { path: ":memory:" } }, query, tables),
        { code: "forbidden" })
})

for (const engine of ["rest", "graphql"] as const) {
    test(engine + " cannot use a database driver, SQL or a write plan", async () => {
        const denied = { code: "forbidden" }
        assert.throws(() => queryDialect(engine), denied)
        assert.throws(() => compileDataset("SELECT id FROM users", tables, engine), denied)
        // Exercise runtime rejection even if an untyped caller bypasses source narrowing.
        const forged = { id, name: engine, engine, config: {} } as unknown as Datasource
        const access = new SourceAccess({ dataDir: "" })
        await assert.rejects(access.describe(forged), denied)
        await assert.rejects(access.execute(forged, { sql: "SELECT 1", parameters: [] }), denied)
        await access.close()
        assert.throws(() => bindWrite(forged, tables[0]!, { columns: ["id"], operations: ["delete"], maxRows: 1 },
            { table: "users", operation: "delete", columns: [], rows: [], conditions: [] }), denied)
    })

    test(engine + " metadata never grants relational actions or lookup", () => {
        assert.equal(supportsLookup(tables[0]!, tables[1]!, relations[0]!, engine), false)
        const actions = new ReadActionCatalog().describe({ id, engine, tables, primaryKeyTables: tables, relations, warnings: [] })
        assert.deepEqual(actions.map(a => a.id), ["schema.describe", "data.query"])
        assert.deepEqual(actions[1]?.constraints, { maxRows: 200, maxFilters: 0, joins: false })
        const info = listWorkspaceCapabilities.execute({ category: "query" }, {
            sources: [{ id, tables, actions }], getDataset: () => undefined,
        })
        assert.ok(info.ok)
        assert.doesNotMatch(JSON.stringify(info.data), /distinct|sql|groupBy|fixed_filters/)
    })
}
