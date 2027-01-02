import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { ReadActionCatalog } from "../../server/actions/read-catalog.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { WorkspaceTools } from "../../server/ai/workspace-tools.js"
import { compileDataset } from "../../server/datasources/sql/select.js"
import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import { assertDraft, assistantInput, fixturePrepareRead, fixtureSchema, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"

const tables = [{ name: "hidden_catalog", columns: [{ name: "n", type: "integer" }] }]
function source(engine: DatasourceEngine, warnings: string[] = []) {
    const id = randomUUID()
    const actions = new ReadActionCatalog().describe({ id, engine, tables, primaryKeyTables: tables, relations: [], warnings })
    return { id, engine, tables, actions }
}

const sql = { category: "sql" }
const tool = "list_workspace_capabilities"
const options = { signal: new AbortController().signal, describeSql: () => assert.fail("no SQL submission"),
    recordAction: () => assert.fail("no action grant"), getDataset: () => assert.fail("no field evidence") }

for (const [engine, name, expression, denied, driver] of [
    ["sqlite", "IFNULL", "IFNULL(n, 0)", "CHAR_LENGTH", "?"],
    ["file", "IFNULL", "IFNULL(n, 0)", "CHAR_LENGTH", "?"],
    ["postgresql", "CHAR_LENGTH", "CHAR_LENGTH('x')", "IFNULL", "$1"],
    ["mysql", "IFNULL", "IFNULL(n, 0)", "JULIANDAY", "?"],
] as const) test("F07 SQL discovery and compilation use the same rules for " + engine, () => {
    const selected = source(engine)
    const sibling = source("postgresql")
    const tools = new WorkspaceTools({ ...options, sources: [selected, sibling] })
    const result = tools.run(tool, { ...sql, sourceId: selected.id })
    assert.ok(result.ok)
    const { capabilities } = result.data as { capabilities: { sql: {
        functions: { scalar: Record<string, string> }; limits: { selectDepth: number }
        proposalsOnly?: unknown
    } } }
    assert.doesNotMatch(JSON.stringify(result), new RegExp("hidden_catalog|" + sibling.id))
    assert.partialDeepStrictEqual(capabilities.sql, {
        sourceId: selected.id, engine, dialect: engine === "file" ? "sqlite" : engine,
        joins: [], parameters: { input: ":name", driverExample: driver },
        limits: { maxLength: 8192, sourcesPerSelect: 8, ctesPerSelect: 5, totalSelects: 16 },
        functions: { aggregates: { COUNT: "integer" }, windows: { ROW_NUMBER: "integer" }, aggregateFilter: engine !== "mysql" },
    })
    assert.equal(!!capabilities.sql.proposalsOnly, engine !== "file")
    assert.ok(capabilities.sql.functions.scalar[name])
    assert.equal(capabilities.sql.functions.scalar[denied], undefined)
    const query = (expr: string) => compileDataset("SELECT " + expr + " AS output_n FROM hidden_catalog WHERE n > :min_n",
        tables, engine, [], "", undefined, { min_n: 2 })
    const compiled = query(expression)
    assert.equal(compiled.table.columns[0]!.type, "integer")
    assert.ok(compiled.sql.includes(driver))
    capabilities.sql.functions.scalar[denied] = "text"
    assert.throws(() => query(denied + "(n)"))
    const nested = (depth: number) => "SELECT n FROM (".repeat(depth) + "SELECT n FROM hidden_catalog" + ") t".repeat(depth)
    const { selectDepth } = capabilities.sql.limits
    assert.doesNotThrow(() => compileDataset(nested(selectDepth), tables, engine))
    assert.throws(() => compileDataset(nested(selectDepth + 1), tables, engine), /复杂度/)
})

test("F07 SQL help is scoped, optional and cannot confer a write or a query tool", () => {
    const db = source("sqlite")
    const scopes = [db, source("rest"), source("graphql"), source("mysql", ["tables_truncated"])]
    const tools = new WorkspaceTools({ ...options, sources: scopes })
    const summary = tools.run(tool, { category: "query" })
    assert.ok(summary.ok)
    assert.doesNotMatch(JSON.stringify(summary), /IFNULL|STRFTIME/)
    assert.equal(tools.run(tool, sql).ok, false)
    for (const id of [...scopes.slice(1).map(s => s.id), randomUUID()]) {
        const result = tools.run(tool, { ...sql, sourceId: id })
        assert.partialDeepStrictEqual(result, { ok: false, code: "scope_restricted" })
        assert.doesNotMatch(JSON.stringify(result), new RegExp("hidden_catalog|" + id))
    }
    for (const scope of [{ componentOnly: true }, { target: "count" as const }, { describeSql: undefined }]) {
        const restricted = new WorkspaceTools({ ...options, sources: [db], ...scope })
        assert.equal(restricted.tools.propose_sql, undefined)
        assert.equal(restricted.run(tool, sql).ok, false)
    }
    const read = new WorkspaceTools({ ...options, sources: [db], standaloneOnly: true }).run(tool, sql)
    assert.ok(read.ok)
    assert.doesNotMatch(JSON.stringify(read), /INSERT|UPDATE|DELETE/)
})

test("F07 only a source with a confirmed relationship advertises mapped joins", () => {
    const id = randomUUID()
    const engine = "sqlite"
    const linked = [...tables, { name: "private_parent", columns: [{ name: "n", type: "integer", primaryKeyPosition: 1 }] }]
    const relation = { fromTable: tables[0]!.name, toTable: "private_parent", mappings: [{ from: "n", to: "n" }] }
    for (const approved of [false, true]) {
        const relations = [{ ...relation, id: approved ? randomUUID() : undefined }]
        const actions = new ReadActionCatalog().describe({ id, engine, tables: linked, primaryKeyTables: linked, relations, warnings: [] })
        const tools = new WorkspaceTools({ ...options, sources: [{ id, engine, tables: linked, actions }] })
        const result = tools.run(tool, sql)
        assert.ok(result.ok)
        assert.doesNotMatch(JSON.stringify(result), /private_parent|hidden_catalog/)
        const joins = (result.data as { capabilities: { sql: { joins: string[] } } }).capabilities.sql.joins
        assert.deepEqual(joins, approved ? ["INNER JOIN", "LEFT JOIN"] : [])
        for (const join of ["INNER JOIN", "LEFT JOIN", "CROSS JOIN"]) {
            const compile = () => compileDataset("SELECT a.n FROM hidden_catalog a " + join + " private_parent b ON a.n = b.n",
                linked, engine, relations)
            if (joins.includes(join)) assert.doesNotThrow(compile)
            else assert.throws(compile)
        }
    }
})

test("F07 a local planner can request its dialect after rejection and resubmit a checked query", async () => {
    const sourceId = randomUUID()
    let calls = 0
    let prepared = 0
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id: sourceId, engine: "sqlite", name: "test" }), isScopeCurrent: () => true,
        describe: async () => fixtureSchema({ warnings: [], tables }),
        prepareRead: async query => { prepared++; return fixturePrepareRead(query) },
    }, () => ({
        async request(prompt) {
            const { results } = prompt as MockContext
            const submit = (fn: string) => toolCall("propose_workspace", { create: { title: "读数",
                queries:[{ datasourceId:sourceId, sql: "SELECT " + fn + "(n, 0) AS value_n FROM hidden_catalog" }], components: [{ type: "table" }] } })
            if (++calls === 1) return toolCall("describe_dataset", { sourceId, tableName: tables[0]!.name })
            if (calls === 2) return submit("UNAVAILABLE_FN")
            if (calls === 3) {
                assert.equal(prepared, 0)
                assert.match(JSON.stringify(prompt), /当前方言/)
                return toolCall(tool, { ...sql, sourceId })
            }
            assert.equal(calls, 4)
            const page = results.find(result => result.tool === tool)?.data
            assert.partialDeepStrictEqual(page, { capabilities: { sql: { functions: { scalar: { IFNULL: "firstTypedInput" } } } } })
            return submit("IFNULL")
        },
    }))
    const draft = assertDraft(await assistant.turn(assistantInput({ instruction: "按可用表达式输出", datasourceIds: [sourceId] }), turnOptions))
    assert.equal(prepared, 1)
    assert.match(draft.queries[0]!.sql!, /IFNULL/)
})
