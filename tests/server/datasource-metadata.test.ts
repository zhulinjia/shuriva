import { readableField } from "../fixtures/native-query.js"
import { strict as assert } from "node:assert"
import { createServer } from "node:http"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import Database from "better-sqlite3"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { buildAiMetadata } from "../../server/datasources/ai-metadata.js"
import { applyKeys, groupColumns } from "../../server/datasources/metadata.js"
import { describeMysql } from "../../server/datasources/adapters/mysql.js"
import { seedModelService } from "../fixtures/model-service.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import type { DatasourcePreferences, DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import type { Storage } from "../../server/storage.js"
import { assistantResponseSchema, evidenceResponseSchema } from "../../shared/schemas/assistant-turn.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput } from "../fixtures/assistant-input.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

test("MySQL TLS rejects IP literals before opening a connection", async () => {
    for (const host of ["127.0.0.1", "::1"]) {
        await assert.rejects(
            describeMysql({
                id: "test-source",
                name: "MySQL",
                engine: "mysql",
                config: { host, port: 3306, database: "example", user: "example", password: "", ssl: true },
            }),
            { message: "MySQL TLS requires a DNS hostname" },
        )
    }
})

test("SQLite schema, notes, relationships and scope persist separately without modifying the source", async (t) => {
    const { app, storage, directory, login, createSource } = await createFixture(t)
    const cookie = await login()
    const path = join(directory, "business.sqlite")
    const db = new Database(path)
    db.exec(`CREATE TABLE customers (tenant_id INTEGER NOT NULL, customer_id INTEGER NOT NULL, name TEXT, PRIMARY KEY (tenant_id, customer_id));
      CREATE TABLE orders (id INTEGER PRIMARY KEY, tenant_id INTEGER, customer_id INTEGER, amount REAL NOT NULL,
        FOREIGN KEY (tenant_id, customer_id) REFERENCES customers);
      CREATE VIEW order_view AS SELECT id, amount FROM orders;
      CREATE TABLE "quoted""table" ("quoted""field" TEXT);
      CREATE TABLE sqliteA (value INTEGER, doubled INTEGER GENERATED ALWAYS AS (value * 2));`)
    const original = db.prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name").all()
    db.close()
    const id = await createSource(cookie, "business", path)
    const other = await createSource(cookie, "other", path)
    const getSchema = (sourceId = id) => app.inject({ method: "GET", url: `/api/datasources/${sourceId}/schema`, headers: { cookie } })
    const save = (value: object, sourceId = id) =>
        app.inject({ method: "PUT", url: `/api/datasources/${sourceId}/metadata`, headers: { ...WRITE_HEADERS, cookie }, payload: value })
    assert.equal((await app.inject({ method: "GET", url: `/api/datasources/${id}/schema` })).statusCode, 401)
    assert.equal(
        (
            await app.inject({
                method: "PUT",
                url: `/api/datasources/${id}/metadata`,
                headers: { cookie },
                payload: emptyDatasourcePreferences(),
            })
        ).statusCode,
        403,
    )
    const response = await getSchema()
    assert.equal(response.statusCode, 200, response.body)
    const schema = response.json() as DatasourceSchema
    assert.deepEqual(schema.warnings, [])
    const customers = schema.tables.find((table) => table.name === "customers")!
    const orders = schema.tables.find((table) => table.name === "orders")!
    assert.equal(customers.columns.find((column) => column.name === "tenant_id")?.primaryKeyPosition, 1)
    assert.equal(customers.columns.find((column) => column.name === "customer_id")?.primaryKeyPosition, 2)
    assert.equal(orders.columns.find((column) => column.name === "amount")?.nullable, false)
    assert.equal(schema.tables.find((table) => table.name === "order_view")?.kind, "view")
    assert.equal(schema.tables.find((table) => table.name === 'quoted"table')?.columns[0]?.name, 'quoted"field')
    assert.deepEqual(
        schema.tables.find((table) => table.name === "sqliteA")?.columns.map((column) => column.name),
        ["value", "doubled"],
    )
    assert.deepEqual(orders.relations?.[0]?.mappings, [
        { from: "tenant_id", to: "tenant_id" },
        { from: "customer_id", to: "customer_id" },
    ])
    const preferences: DatasourcePreferences = {
        revision: 1,
        tables: [{ name: "orders", description: "订单业务说明", columns: [{ name: "amount", description: "订单金额说明" }] }],
        relations: [
            {
                id: randomUUID(),
                fromTable: "orders",
                toTable: "customers",
                mappings: [{ from: "customer_id", to: "customer_id" }],
                description: "业务确认",
            },
        ],
        access: { version: 3, tables: [{ name: "orders", columns: ["id", "amount"].map(readableField) }] },
    }
    const saved = await save(preferences)
    assert.equal(saved.statusCode, 200, saved.body)
    assert.equal(saved.json().revision, 2)
    const authored = { ...preferences, revision: 2, tables: preferences.tables.map(t => ({
        ...t, origin: "user", columns: t.columns.map(c => ({ ...c, origin: "user" })),
    })) }
    assert.deepEqual((await getSchema()).json().preferences, authored)
    const peer = (await getSchema(other)).json().preferences
    assert.equal(peer.revision, 1)
    assert.deepEqual(peer.tables, [])
    assert.deepEqual(peer.relations, [])
    const stored = storage.db.prepare("SELECT encrypted_payload FROM datasource_metadata WHERE datasource_id = ?").get(id) as {
        encrypted_payload: string
    }
    assert.ok(!stored.encrypted_payload.includes("订单业务说明"))
    assert.equal((await save(preferences)).statusCode, 409)
    const invalid = { ...preferences, revision: 2, relations: [{ ...preferences.relations[0], id: randomUUID(), toTable: "missing" }] }
    assert.equal((await save(invalid)).statusCode, 400)
    const after = new Database(path, { readonly: true })
    assert.deepEqual(after.prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name").all(), original)
    after.close()
    const changed = new Database(path)
    changed.exec("DROP TABLE customers")
    changed.close()
    assert.deepEqual((await getSchema()).json().preferences, authored)
    assert.equal((await save({ ...preferences, revision: 2 })).statusCode, 200)
    assert.equal(
        (await app.inject({ method: "DELETE", url: `/api/datasources/${id}`, headers: { ...WRITE_HEADERS, cookie } })).statusCode,
        200,
    )
    assert.equal(storage.db.prepare("SELECT 1 FROM datasource_metadata WHERE datasource_id = ?").get(id), undefined)
})

test("structure limits and incomplete composite relations are reported instead of fabricated", () => {
    const rows = Array.from({ length: 10001 }, (_, index) => ({ table_name: "large", column_name: `field_${index}`, data_type: "text" }))
    const limited = groupColumns(rows)
    assert.equal(limited.tables[0]?.columns.length, 10000)
    assert.ok(limited.warnings.some((warning) => warning.code === "columns_truncated"))
    applyKeys(limited, [], "public")
    assert.ok(limited.warnings.some((warning) => warning.code === "keys_unavailable"))
    const schema = groupColumns([
        { table_name: "orders", column_name: "a", data_type: "int" },
        { table_name: "orders", column_name: "b", data_type: "int" },
    ])
    applyKeys(
        schema,
        [
            {
                table_name: "orders",
                column_name: "a",
                constraint_name: "fk",
                constraint_type: "FOREIGN KEY",
                ordinal_position: 1,
                referenced_table_schema: "public",
                referenced_table_name: "target",
                referenced_column_name: "a",
            },
            {
                table_name: "orders",
                column_name: "b",
                constraint_name: "fk",
                constraint_type: "FOREIGN KEY",
                ordinal_position: 2,
                referenced_table_schema: null,
                referenced_table_name: null,
                referenced_column_name: null,
            },
        ],
        "public",
    )
    assert.deepEqual(schema.tables[0]?.relations, [])
    assert.ok(schema.warnings.some((warning) => warning.code === "relations_incomplete"))
    const restricted = groupColumns([
        { table_name: "orders", column_name: "a", data_type: "int" },
        { table_name: "target", column_name: "a", data_type: "int" },
    ])
    applyKeys(
        restricted,
        [
            {
                table_name: "orders",
                column_name: "a",
                constraint_name: "pk",
                constraint_type: "PRIMARY KEY",
                ordinal_position: 1,
                referenced_table_schema: null,
                referenced_table_name: null,
                referenced_column_name: null,
            },
            {
                table_name: "orders",
                column_name: null,
                constraint_name: "pk",
                constraint_type: "PRIMARY KEY",
                ordinal_position: 2,
                referenced_table_schema: null,
                referenced_table_name: null,
                referenced_column_name: null,
            },
            {
                table_name: "orders",
                column_name: "a",
                constraint_name: "external",
                constraint_type: "FOREIGN KEY",
                ordinal_position: 1,
                referenced_table_schema: "private_db",
                referenced_table_name: "private_table",
                referenced_column_name: "a",
            },
        ],
        "public",
    )
    assert.equal(restricted.tables[0]?.columns[0]?.primaryKeyPosition, undefined)
    assert.ok(restricted.warnings.some((warning) => warning.code === "keys_incomplete"))
    assert.ok(restricted.warnings.some((warning) => warning.code === "relations_outside_scope"))
    assert.ok(!JSON.stringify(restricted).includes("private_table"))
})

const explanation = { kind: "finish", blocks: [{ kind: "explanation", text: "无法核实所需的字段，未创建工作台。请检查可用范围。" }] }

async function serveSteps(t: TestContext, storage: Storage, nextStep: (context: string, results: number | undefined) => unknown) {
    const provider = createServer((request, response) => {
        let body = ""
        request.on("data", (chunk: Buffer) => {
            body += chunk.toString()
        })
        request.on("end", () => {
            const input = JSON.parse(body) as { messages: { role: string; content: string }[] }
            const context = input.messages.find((message) => message.role === "user")!.content
            const { purpose, results } = JSON.parse(context) as { purpose?: string; results?: unknown[] }
            if (purpose === "explain_failure") assert.equal(results, undefined)
            else assert.ok(Array.isArray(results))
            const reply = chatToolReply(nextStep(context, results?.length), "assistant_step")
            response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply))
        })
    })
    await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve))
    t.after(
        () =>
            new Promise<void>((resolve) => {
                provider.close(() => resolve())
                provider.closeAllConnections()
            }),
    )
    const address = provider.address()
    assert.ok(address && typeof address === "object")
    seedModelService(storage, { provider: "custom", baseUrl: `http://127.0.0.1:${address.port}/v1`, model: "test-model", apiKey: "private-key" })
}

test("SQLite table limit permits partial evidence but never a draft bound to an incomplete source", async (t) => {
    const { app, storage, directory, login, createSource } = await createFixture(t)
    const cookie = await login()
    const path = join(directory, "many-tables.sqlite")
    const db = new Database(path)
    db.transaction(() => {
        for (let index = 0; index < 501; index++) db.exec(`CREATE TABLE table_${index} (id INTEGER PRIMARY KEY)`)
    })()
    db.close()
    const id = await createSource(cookie, "large", path)
    const schema = await app.inject({ method: "GET", url: `/api/datasources/${id}/schema`, headers: { cookie } })
    assert.equal(schema.statusCode, 200, schema.body)
    assert.equal(schema.json().tables.length, 500)
    assert.ok(schema.json().warnings.some((warning: { code: string }) => warning.code === "tables_truncated"))
    const document = workspaceDocumentSchema.parse({
        ...documentFor(id), version: 2,
        queries: [{ ...documentFor(id).queries[0], table: "table_0", fields: ["id"], sql: "SELECT id FROM table_0" }],
    })
    let attemptDraft = false
    let calls = 0
    await serveSteps(t, storage, (_, results) => {
        calls++
        if (results === undefined) return explanation
        if (!results) return { kind: "call", tool: "describe_dataset", args: { sourceId: id, tableName: "table_0",
            delivery: { goal: attemptDraft ? "create" : "answer", requirements: [{ requirement: "查看记录" }] } } }
        return attemptDraft
            ? { kind: "call", tool: "propose_workspace", args: { mode: "create", candidate: document } }
            : { kind: "finish", blocks: [{ kind: "evidence", ref: "r1" }] }
    })
    const submit = (current?: typeof document) => app.inject({
        method: "POST", url: "/api/assistant/turns", headers: { ...WRITE_HEADERS, cookie },
        payload: assistantInput({ instruction: "查看记录", datasourceIds: [id], current }),
    })
    const browse = await submit()
    assert.equal(browse.statusCode, 200, browse.body)
    const [evidence] = browse.json().blocks
    assert.equal(evidence.kind, "evidence")
    assert.match(evidence.warning, /不完整/)
    assert.equal(evidence.rows[0].cells[0], "id")
    assert.equal(calls, 2)
    attemptDraft = true
    const rejected = await submit()
    assert.equal(rejected.statusCode, 200, rejected.body)
    assert.partialDeepStrictEqual(rejected.json().blocks, [{ kind: "text", modelText: true, blocked: "no_progress" }])
    assert.equal(calls, 2 + 2 + defaultAssistantLimits.stallLimit + 1, "bounded repeats followed by one isolated explanation")
    const beforeInvalid = calls
    const invalidEditor = await submit(document)
    assert.equal(invalidEditor.statusCode, 400, invalidEditor.body)
    assert.equal(invalidEditor.json().code, "ai_binding_unavailable")
    assert.equal(calls, beforeInvalid, "an unavailable editor binding cannot start a model call")
})

test("AI receives selected metadata and descriptions only; current and generated queries obey the same scope", async (t) => {
    const { app, storage, login, createSqliteFile, createSource } = await createFixture(t)
    const cookie = await login()
    const path = createSqliteFile("new", ["private-business-record"])
    const db = new Database(path)
    db.exec("ALTER TABLE records ADD COLUMN secret_field TEXT; CREATE TABLE secret_table (secret_column TEXT)")
    db.close()
    const id = await createSource(cookie, "business", path)
    const preferences: DatasourcePreferences = {
        revision: 1,
        tables: [
            { name: "records", description: "用户提供的表说明", columns: [{ name: "name", description: "用户提供的字段说明" }] },
            { name: "secret_table", description: "秘密表说明", columns: [] },
        ],
        relations: [],
        access: { version: 3, tables: [{ name: "records", columns: ["id", "name"].map(readableField) }] },
    }
    assert.equal(
        (
            await app.inject({
                method: "PUT",
                url: `/api/datasources/${id}/metadata`,
                headers: { ...WRITE_HEADERS, cookie },
                payload: preferences,
            })
        ).statusCode,
        200,
    )
    const captures: string[] = []
    let invalidResponse = false
    const deniedQuery = { id: "records", datasourceId: id, limit: 2, sql: "SELECT secret_field FROM records" }
    const document = workspaceDocumentSchema.parse({ ...documentFor(id), version: 2 })
    document.queries[0]!.fields = ["id", "name"]
    document.queries[0]!.sql = "SELECT id, name FROM records"
    await serveSteps(t, storage, (context, results) => {
        captures.push(context)
        if (results === undefined) return explanation
        if (!results) return { kind: "call", tool: "describe_dataset", args: { sourceId: id, tableName: "records",
            delivery: { goal: "create", requirements: [{ requirement: "创建记录列表" }] } } }
        if (results === 1) return { kind: "call", tool: "list_workspace_capabilities", args: { category: "component" } }
        if (results > 2) return { kind: "finish", blocks: [{ kind: "draft", ref: "r3" }] }
        const query = invalidResponse ? deniedQuery : { ...deniedQuery, sql: document.queries[0]!.sql }
        const candidate = { ...document, queries: [query] }
        return { kind: "call", tool: "propose_workspace", args: { mode: "create", candidate } }
    })
    const generate = (current?: typeof document) =>
        app.inject({
            method: "POST",
            url: "/api/assistant/turns",
            headers: { ...WRITE_HEADERS, cookie },
            payload: assistantInput({ instruction: "查看记录", datasourceIds: [id], current }),
        })
    const generated = await generate()
    assert.equal(generated.statusCode, 200, generated.body)
    assert.deepEqual(generated.json().blocks, [{ kind: "draft", mode: "create", document }])
    assert.deepEqual(JSON.parse(captures[0]!).directory, [
        { sourceId: id, tables: [{ tableName: "records", description: "用户提供的表说明" }] },
    ])
    assert.doesNotMatch(captures[0]!, /用户提供的字段说明/)
    assert.ok(!Object.hasOwn(JSON.parse(captures[1]!), "directory"))
    assert.ok(captures[1]!.includes("用户提供的表说明"))
    assert.ok(captures[1]!.includes("用户提供的字段说明"))
    const excludedCurrent = workspaceDocumentSchema.parse({ ...documentFor(id), version: 2 })
    const standalone = await generate(excludedCurrent)
    assert.equal(standalone.statusCode, 200)
    assert.ok(!standalone.json().blocks.some((block: { kind: string }) => block.kind === "draft"))
    const afterDenied = captures.length
    invalidResponse = true
    const rejected = await generate()
    assert.equal(rejected.statusCode, 200)
    assert.partialDeepStrictEqual(rejected.json().blocks, [{ kind: "text", modelText: true, blocked: "no_progress" }])
    assert.equal(JSON.parse(captures.at(-1)!).purpose, "explain_failure")
    assert.ok(captures.length > afterDenied)
    assert.match(captures.slice(afterDenied).join(" "), /validation|不可用|未授权/)
    let corrections = 0
    for (const [index, capture] of captures.entries()) {
        // The model guessed this column. Only its own exact SQL may be returned for repair.
        const { submitted, ...context } = JSON.parse(capture) as Record<string, unknown>
        if (submitted !== undefined) {
            assert.ok(index > afterDenied && context.validation)
            assert.deepEqual(submitted, { mode: "create", candidate: { queries: [deniedQuery] } })
            corrections++
        }
        assert.doesNotMatch(JSON.stringify(context), /secret_field|secret_table|secret_column|秘密表说明|private-business-record|private-key/)
    }
    assert.ok(corrections > 0)
    assert.doesNotMatch(rejected.body, /secret_field|secret_table|secret_column|秘密表说明|private-business-record|private-key/)
})

test("SQLite evidence pages use the signed cursor without model calls and stop after DDL", async (t) => {
    const { app, storage, login, createSqliteFile, createSource } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const path = createSqliteFile("one", ["private-record"])
    const db = new Database(path)
    try {
        for (let index = 0; index < 22; index++) db.exec(`CREATE TABLE demo_${index} (id INTEGER PRIMARY KEY)`)
    } finally {
        db.close()
    }
    const id = await createSource(cookie, "business", path)
    const captures: string[] = []
    await serveSteps(t, storage, (context, results) => {
        captures.push(context)
        const { page } = JSON.parse(context) as { page?: { args: object } }
        return results
            ? { kind: "finish", blocks: [{ kind: "evidence", ref: "r1" }] }
            : { kind: "call", tool: "list_datasets", args: { ...page?.args ?? { search: "demo" },
                delivery: { goal: "answer", requirements: [{ requirement: "查看目录" }] } } }
    })
    const submit = (instruction: string, ref?: string) => app.inject({
        method: "POST", url: "/api/assistant/turns", headers,
        payload: { ...assistantInput({ instruction, datasourceIds: [id] }), continuation: ref ? { pageRef: ref } : undefined },
    })
    const page = (pageRef: string, session = cookie) => app.inject({
        method: "POST", url: "/api/assistant/evidence-page", headers: { ...WRITE_HEADERS, cookie: session },
        payload: { requestId: randomUUID(), pageRef },
    })
    const first = await submit("列出 demo 表")
    assert.equal(first.statusCode, 200, first.body)
    const [list] = assistantResponseSchema.parse(first.json()).blocks
    assert.ok(list?.kind === "evidence" && list.pageRef)
    assert.equal(list.rows.length, 20)
    const next = await page(list.pageRef)
    assert.equal(next.statusCode, 200, next.body)
    const nextPage = evidenceResponseSchema.parse(next.json()).block
    assert.equal(nextPage.rows.length, 2)
    assert.equal(nextPage.pageRef, undefined)
    const names = [...list.rows, ...nextPage.rows].map(({ cells }) => cells[1])
    assert.equal(new Set(names).size, 22)
    assert.ok(names.every((name) => name?.startsWith("demo_")))
    const expand = nextPage.rows[0]!.pageRef!
    const detail = await page(expand)
    assert.equal(detail.statusCode, 200, detail.body)
    assert.equal(evidenceResponseSchema.parse(detail.json()).block.rows[0]?.cells[0], "id")
    assert.equal((await page(list.pageRef + "x")).statusCode, 409)
    assert.equal((await page(list.pageRef, "")).statusCode, 401)
    assert.equal(captures.length, 2)
    const continued = await submit("再看下一页", list.pageRef)
    assert.equal(continued.statusCode, 200, continued.body)
    const [more] = assistantResponseSchema.parse(continued.json()).blocks
    assert.ok(more?.kind === "evidence")
    assert.deepEqual(more.rows.map(({ cells }) => cells), nextPage.rows.map(({ cells }) => cells))
    assert.equal(captures.length, 4)
    assert.ok(captures.every((context) => !context.includes(list.pageRef!) && !context.includes("private-record")))
    const ddl = new Database(path)
    try {
        ddl.exec("ALTER TABLE demo_0 RENAME COLUMN id TO new_field")
    } finally {
        ddl.close()
    }
    for (const expired of [await page(list.pageRef), await submit("再看下一页", list.pageRef)]) {
        assert.ok([403, 409].includes(expired.statusCode), expired.body)
        assert.equal(expired.json().code, expired.statusCode === 403 ? "forbidden" : "ai_source_scope_changed")
        assert.doesNotMatch(expired.body, /new_field|private-record/)
    }
    assert.equal(captures.length, 4)
})

test("user descriptions override database comments in the model context", () => {
    const schema = {
        tables: [
            {
                name: "orders",
                comment: "database table comment",
                columns: [{ name: "amount", type: "numeric", comment: "database column comment" }],
            },
        ],
        warnings: [],
    }
    const preferences = {
        ...emptyDatasourcePreferences(),
        access: { version: 3 as const, tables: [{ name: "orders", columns: [readableField("amount")] }] },
        tables: [{ name: "orders", description: "表说明", columns: [{ name: "amount", description: "金额" }] }],
    }
    const context = JSON.stringify(buildAiMetadata(schema, preferences, "sqlite", randomUUID()))
    assert.ok(context.includes("表说明") && context.includes("金额"))
    assert.ok(!context.includes("database table comment") && !context.includes("database column comment"))
})

test("model relations contain only selected endpoints and fields", () => {
    const schema = {
        tables: [
            {
                name: "orders",
                columns: [{ name: "customer_id", type: "int" }],
                relations: [
                    {
                        name: "fk",
                        fromTable: "orders",
                        toSchema: null,
                        toTable: "customers",
                        sameDatasource: true,
                        mappings: [{ from: "customer_id", to: "id" }],
                        source: "database" as const,
                    },
                ],
            },
            { name: "customers", columns: [{ name: "id", type: "int" }] },
        ],
        warnings: [],
    }
    const preferences: DatasourcePreferences = {
        ...emptyDatasourcePreferences(),
        relations: [
            {
                id: randomUUID(),
                fromTable: "orders",
                toTable: "customers",
                mappings: [{ from: "customer_id", to: "id" }],
                description: "订单属于客户",
            },
        ],
        access: { version: 3, tables: [
                { name: "orders", columns: ["customer_id"].map(readableField) },
                { name: "customers", columns: ["id"].map(readableField) },
            ],
        },
    }
    const complete = buildAiMetadata(schema, preferences, "sqlite", randomUUID())
    assert.deepEqual(
        complete.relations.map((relation) => relation.source),
        ["database", "user"],
    )
    assert.equal(complete.relations[1]?.description, "订单属于客户")
    const limited = buildAiMetadata(schema, {
        ...preferences,
        access: { version: 3, tables: [{ name: "orders", columns: ["customer_id"].map(readableField) }] },
    }, "sqlite", randomUUID())
    assert.deepEqual(limited.relations, [])
    assert.ok(!JSON.stringify(limited).includes("customers"))
})
