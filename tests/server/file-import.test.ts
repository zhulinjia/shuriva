import { testAccess, readableField } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import Database from "better-sqlite3"
import { strToU8, zipSync } from "fflate"
import { createApplication } from "../../server/application.js"
import { ServiceError } from "../../server/errors.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { datasourceSchemaResponse } from "../../shared/schemas/datasource-metadata.js"
import { fileDatasourcePath } from "../../server/datasources/files/snapshot.js"
import { FileImportParser } from "../../server/datasources/files/file-import-parser.js"
import { parseFiles } from "../../server/datasources/files/parser.js"
import { temporalFormat } from "../../server/datasources/temporal.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const csv = (name: string, data: string) => ({ name, content: Buffer.from(data).toString("base64") })
const orders = csv("orders.csv", '\uFEFF订单,客户编码,金额,备注\r\nA,001,25.5,"blue,green"\r\nB,002,12.5,"line1\nline2"\r\nC,099,3.5,\r\n')
const selection = (fileIndex: number, sheet: string, mode: "add" | "replace" = "add") => ({ fileIndex, sheet, table: sheet, mode })

test("the initial import grants only chosen destination names, and a replacement cannot restore a revoked column", async t => {
    const { app, login } = await createFixture(t)
    const headers = { ...WRITE_HEADERS, cookie: await login() }
    const created = await app.inject({ method: "POST", url: "/api/file-import", headers, payload: {
        name: "sample", files: [csv("a.csv", "id,amount\n1,34"), csv("b.csv", "other\n3")],
        tables: [{ ...selection(0, "a"), table: "renamed" }],
    } })
    assert.equal(created.statusCode, 201, created.body)
    const base = "/api/datasources/" + created.json().id
    const read = async () => datasourceSchemaResponse.parse((await app.inject({ url: base + "/schema", headers })).json())
    const { preferences, tables, fileRevision } = await read()
    assert.deepEqual(tables.map(t => t.name), ["renamed"])
    assert.deepEqual(preferences.access, testAccess(tables))
    const access = { version: 3, tables: [{ name: "renamed", columns: [readableField("id")] }] }
    const saved = await app.inject({ method: "PUT", url: base + "/metadata", headers,
        payload: { ...preferences, expectedFileRevision: fileRevision, access } })
    assert.equal(saved.statusCode, 200, saved.body)
    const replaced = await app.inject({ method: "POST", url: base + "/file-import", headers, payload: {
        revision: fileRevision, files: [csv("a.csv", "id,amount,extra\n2,35,1"), csv("b.csv", "other\n3")],
        tables: [{ ...selection(0, "a", "replace"), table: "renamed" }, selection(1, "b")],
    } })
    assert.equal(replaced.statusCode, 200, replaced.body)
    assert.deepEqual((await read()).preferences.access, access)
})

test("a metadata edit cannot cross a CSV replacement that preserves the table fingerprint", async t => {
    const { app, login } = await createFixture(t)
    const headers = { ...WRITE_HEADERS, cookie: await login() }
    const files = (value: string) => [csv("orders.csv", "status,price\n" + value + ",1")]
    const created = await app.inject({ method: "POST", url: "/api/file-import", headers,
        payload: { name: "销售", files: files("old"), tables: [selection(0, "orders")] } })
    assert.equal(created.statusCode, 201, created.body)
    const url = "/api/datasources/" + created.json<{ id: string }>().id
    const read = async () => datasourceSchemaResponse.parse((await app.inject({ method: "GET", url: url + "/schema", headers })).json())
    const before = await read()
    const fingerprint = before.tables[0]?.fingerprint
    assert.ok(fingerprint)
    const tables = [{ name: "orders", description: "", columns: [{ name: "status", description: "订单当前所处的阶段" }] }]
    const save = (expectedFileRevision?: number) => app.inject({ method: "PUT", url: url + "/metadata", headers,
        payload: { ...before.preferences, expectedFileRevision, tables } })

    const replaced = await app.inject({ method: "POST", url: url + "/file-import", headers,
        payload: { revision: before.fileRevision, files: files("new"), tables: [selection(0, "orders", "replace")] } })
    assert.equal(replaced.statusCode, 200, replaced.body)
    const after = await read()
    assert.equal(before.fileRevision, 1)
    assert.equal(after.fileRevision, 2)
    assert.equal(after.tables[0]?.fingerprint, fingerprint)
    assert.equal(after.preferences.revision, before.preferences.revision)
    assert.equal((await save()).statusCode, 409)
    const stale = await save(before.fileRevision)
    assert.equal(stale.statusCode, 409, stale.body)
    assert.equal(stale.json().code, "file_revision_conflict")
    assert.deepEqual((await read()).preferences, after.preferences)
    assert.equal((await save(after.fileRevision)).statusCode, 200)
    assert.equal((await read()).preferences.tables[0]?.columns[0]?.description, "订单当前所处的阶段")
})

test("file parser slots belong to one instance and are reusable after failed jobs", async () => {
    const parser = new FileImportParser()
    const other = new FileImportParser()
    const badFile = csv("bad.csv", "name,Name\na,b")
    const jobs = Promise.allSettled([parser.parse([orders], true), parser.parse([badFile], false)])
    await assert.rejects(parser.parse([orders], true), { code: "rate_limited" })
    const [independent, [valid, invalid]] = await Promise.all([other.parse([orders], true), jobs])
    assert.equal(independent.tables.length, 1)
    assert.equal(valid.status, "fulfilled")
    assert.equal(invalid.status, "rejected")
    const nextJobs = await Promise.all([parser.parse([orders], true), parser.parse([orders], false)])
    assert.ok(nextJobs.every((job) => job.tables.length === 1))
})

function customersExcel() {
    const ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
    const rs = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    const pkg = "http://schemas.openxmlformats.org/package/2006/relationships"
    const sheet = (rows: string[][]) => strToU8(`<worksheet xmlns="${ns}"><sheetData>` + rows.map((row, i) =>
        `<row r="${i + 1}">` + row.map((cell, j) => `<c r="${String.fromCharCode(65 + j)}${i + 1}" t="inlineStr"><is><t>${cell}</t></is></c>`).join("") + "</row>"
    ).join("") + "</sheetData></worksheet>")
    const bytes = zipSync({
        "[Content_Types].xml": strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>'),
        "_rels/.rels": strToU8(`<Relationships xmlns="${pkg}"><Relationship Id="rId1" Type="${rs}/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
        "xl/workbook.xml": strToU8(`<workbook xmlns="${ns}" xmlns:r="${rs}"><sheets><sheet name="customers" sheetId="1" r:id="rId1"/><sheet name="spare" sheetId="2" r:id="rId2"/></sheets></workbook>`),
        "xl/_rels/workbook.xml.rels": strToU8(`<Relationships xmlns="${pkg}"><Relationship Id="rId1" Type="${rs}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${rs}/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`),
        "xl/worksheets/sheet1.xml": sheet([["编码", "姓名"], ["001", "张三"], ["002", "李四"]]),
        "xl/worksheets/sheet2.xml": sheet([["颜色"], ["蓝"]]),
    })
    return { name: "客户.xlsx", content: Buffer.from(bytes).toString("base64") }
}

test("file date recognition checks the entire column and rejects ambiguous or invalid dates", async () => {
    assert.equal(temporalFormat("2024-02-29"), "date")
    for (const timestamp of ["2024-02-29T21:03", "2024-02-29 23:59:59.321", "2024-02-29T00:30Z", "2024-02-29T18:00:00+05:30"]) {
        assert.equal(temporalFormat(timestamp), "datetime")
    }
    for (const invalid of ["0000-02-29", "2023-02-29", "2024-04-31", "2024-02-29 24:00", "2024-02-29T10:60",
        "2024-02-29T23:59:60", "2024-02-29T10:00+14:01", "2024-02-29 12:00 junk", "2024/02/29", "02/03/2024", "1704067200"]) {
        assert.equal(temporalFormat(invalid), undefined)
    }
    const file = csv("dates.csv", ["day,stamp,mixed,late,numeric,code",
        ...Array<string>(5).fill("2024-02-29,2024-02-29T19:00:00+08:00,2024-02-29,2024-02-29,1,001"),
        ",,2024-02-29 12:00,invalid,2024-02-29,002"].join("\n"))
    const { tables } = await parseFiles([file], true)
    assert.deepEqual(tables[0]?.types, ["DATE", "DATETIME", "TEXT", "TEXT", "TEXT", "TEXT"])
    assert.equal(tables[0]?.rows.length, 5)
    assert.deepEqual(tables[0]?.rows[0], ["2024-02-29", "2024-02-29T19:00:00+08:00", "2024-02-29", "2024-02-29", "1", "001"])
})

test("native Excel serial dates keep their calendar day and local clock, including midnight", async () => {
    const { unzipSync, strFromU8 } = await import("fflate")
    const workbook = customersExcel()
    const entries = unzipSync(Buffer.from(workbook.content, "base64"))
    const sheet = "xl/worksheets/sheet1.xml"
    const rels = "xl/_rels/workbook.xml.rels"
    entries[rels] = strToU8(strFromU8(entries[rels]!).replace("</Relationships>",
        '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'))
    entries["xl/styles.xml"] = strToU8('<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        '<cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="22"/></cellXfs></styleSheet>')
    entries[sheet] = strToU8(strFromU8(entries[sheet]!).replace(/<c r="([AB][23])"[^>]*>.*?<\/c>/g, (_, ref: string) =>
        '<c r="' + ref + '" s="' + (ref.startsWith("A") ? 1 : 2) + '"><v>' + (ref === "B3" ? 45292.75 : 45292) + '</v></c>'))
    const { tables } = await parseFiles([{ ...workbook, content: Buffer.from(zipSync(entries)).toString("base64") }], false)
    assert.deepEqual(tables[0]?.types, ["DATE", "DATETIME"])
    assert.deepEqual(tables[0]?.rows, [["2024-01-01", "2024-01-01T00:00:00.000"], ["2024-01-01", "2024-01-01T18:00:00.000"]])
})

test("file date columns expose typed previews, support periods and keep the last valid snapshot on type changes", async t => {
    const { storage } = await createFixture(t)
    const { fileImports, sources } = createApplication(storage)
    const file = csv("events.csv", "id,day,stamp\n1,2024-02-29,2024-02-29 23:59:59\n2,2024-03-01,2024-03-01 00:00:00\n3,,")
    const preview = await fileImports.preview([file])
    assert.deepEqual(preview.tables[0]?.columnTypes, ["integer", "date", "datetime"])
    const { id } = await fileImports.create({ name: "事件", files: [file], tables: [selection(0, "events")] })
    const schema = await sources.describe(id)
    assert.deepEqual(schema.tables[0]?.columns.map(column => column.type), ["INTEGER", "DATE", "DATETIME"])
    const replace = (content: string) => fileImports.update(id, {
        revision: 1, tables: [selection(0, "events", "replace")], files: [csv("events.csv", content)],
    })
    await assert.rejects(replace("id,day,stamp\n4,2023-02-29,2024-04-01 00:00:00"), /类型发生变化/)
    const query = { id: "query", datasourceId: id, operation: { id: "data.query", version: 2 } as const, table: "events",
        fields: ["id"], sql: "SELECT id FROM events", limit: 10, offset: 0, filters: [] }
    for (const field of ["day", "stamp"]) {
        const period = { field, range: { type: "fixed" as const, from: "2024-02-29", to: "2024-02-29" } }
        assert.deepEqual(await sources.execute(query, "rows", { period }), [{ id: 1 }])
    }
    await replace("id,day,stamp\n4,2024-03-01,2024-03-01T02:30:00Z\n5,2024-03-01,2024-03-01T08:30:00+08:00")
    const times = { ...query, fields: ["id", "stamp"], sql: "SELECT id, stamp FROM events" }
    const first = { id: 5, stamp: "2024-03-01T08:30:00+08:00" }
    const sorted = await sources.execute(times, "rows", { table: { sorts: [{ field: "stamp", direction: "asc" }] } })
    assert.deepEqual(sorted, [first, { id: 4, stamp: "2024-03-01T02:30:00Z" }])
    assert.deepEqual(await sources.execute({ ...times, sql: times.sql + " ORDER BY stamp ASC LIMIT 1" }), [first])
})

test("file import previews real CSV/XLSX, selects sheets, preserves identifiers, and atomically replaces compatible snapshots", async (t) => {
    const fixture = await createFixture(t)
    const headers = { ...WRITE_HEADERS, cookie: await fixture.login() }
    const files = [orders, customersExcel()]
    const post = (url: string, payload: object) => fixture.app.inject({ method: "POST", url, headers, payload })
    const preview = await post("/api/file-import/preview", { files })
    assert.equal(preview.statusCode, 200, preview.body)
    const tables = preview.json().tables
    assert.deepEqual(tables.map((table: { sheet: string }) => table.sheet), ["orders", "customers", "spare"])
    assert.deepEqual(tables[0].rows[0], ["A", "001", 25.5, "blue,green"])
    assert.equal(tables[0].rows[1][3], "line1\nline2")
    assert.deepEqual(tables[1].rows[0], ["001", "张三"])
    const created = await post("/api/file-import", { name: "销售", files, tables: [selection(0, "orders"), selection(1, "customers")] })
    assert.equal(created.statusCode, 201, created.body)
    const { id } = created.json()
    const schema = await fixture.app.inject({ method: "GET", url: `/api/datasources/${id}/schema`, headers })
    assert.equal(schema.statusCode, 200, schema.body)
    assert.deepEqual(schema.json().tables.map((item: { name: string }) => item.name), ["customers", "orders"])
    assert.equal(schema.json().fileRevision, 1)
    const path = fileDatasourcePath(fixture.storage, id)
    function names() {
        const db = new Database(path, { readonly: true })
        try { return db.prepare("SELECT 姓名 FROM customers ORDER BY 编码").pluck().all() }
        finally { db.close() }
    }
    const update = (uploads: typeof files, selections: ReturnType<typeof selection>[], revision: number) =>
        post(`/api/datasources/${id}/file-import`, { files: uploads, tables: selections, revision })
    const uploaded = [csv("customers.csv", "编码,姓名\n001,王五\n002,李四")]
    const changed = await update(uploaded, [selection(0, "customers", "replace")], 1)
    assert.equal(changed.statusCode, 200, changed.body)
    assert.deepEqual(names(), ["王五", "李四"])
    const stale = await update(uploaded, [selection(0, "customers", "replace")], 1)
    assert.equal(stale.statusCode, 409)
    assert.equal(stale.json().code, "file_revision_conflict")
    const rollback = await update([csv("customers.csv", "编码,姓名\n001,赵六"), csv("orders.csv", "订单,客户编码\nD,001")],
        [selection(0, "customers", "replace"), selection(1, "orders", "replace")], 2)
    assert.equal(rollback.statusCode, 409, rollback.body)
    assert.deepEqual(names(), ["王五", "李四"])
    const relation = { id: randomUUID(), fromTable: "orders", toTable: "customers", description: "", mappings: [{ from: "客户编码", to: "编码" }] }
    const latest = (await fixture.app.inject({ method: "GET", url: `/api/datasources/${id}/schema`, headers })).json()
    const prefs = await fixture.app.inject({ method: "PUT", url: `/api/datasources/${id}/metadata`, headers,
        payload: { ...latest.preferences, access: testAccess(latest.tables), expectedFileRevision: latest.fileRevision, relations: [relation] } })
    assert.equal(prefs.statusCode, 200, prefs.body)
    const query = {
        id: "orders", datasourceId: id, table: "orders", fields: ["订单", "CustomerName"],
        operation: { id: "data.query", version: 2 }, sql: 'SELECT o."订单", c."姓名" AS "CustomerName" FROM orders o LEFT JOIN customers c ON o."客户编码" = c."编码"',
    }
    const workspace = await post("/api/workspaces", {
        version: 3, title: "销售", queries: [query],
        components: [{ id: "list", type: "table", title: "订单", queryId: "orders" }],
    })
    assert.equal(workspace.statusCode, 201, workspace.body)
    const addedColumn = await update([csv("orders.csv", "订单,客户编码,金额,备注,customername\nA,001,25.5,hello,existing")],
        [selection(0, "orders", "replace")], 2)
    assert.equal(addedColumn.statusCode, 200, addedColumn.body)
    // The explicit projection still resolves the alias to the joined column.
    const afterAddition = await post("/api/workspaces/preview", { document: workspace.json().document, componentId: "list" })
    assert.equal(afterAddition.statusCode, 200, afterAddition.body)
    assert.equal(afterAddition.json().rows.length, 1)
    assert.equal(afterAddition.json().rows[0].CustomerName, "王五")
    assert.doesNotMatch(afterAddition.body, /existing/)
    const badKeys = await update([csv("customers.csv", "编码,姓名\n001,王五\n001,赵六")], [selection(0, "customers", "replace")], 3)
    assert.ok([400, 409].includes(badKeys.statusCode), badKeys.body)
    assert.deepEqual(names(), ["王五", "李四"])
    const addition = await update([csv("stores.csv", "店铺\n甲")], [selection(0, "stores")], 3)
    assert.equal(addition.statusCode, 200, addition.body)
    assert.equal(addition.json().fileRevision, 4)
    const repeatedSheet = await update([orders], ["copies", "more"].map((table) => ({ ...selection(0, "orders"), table })), 4)
    assert.equal(repeatedSheet.statusCode, 400)
})

test("file import requires a session and same origin and rejects unsupported or oversized files, ambiguous columns and wrong targets", async (t) => {
    const fixture = await createFixture(t)
    const payload = { files: [orders] }
    const url = "/api/file-import/preview"
    assert.equal((await fixture.app.inject({ method: "POST", url, headers: WRITE_HEADERS, payload })).statusCode, 401)
    const headers = { ...WRITE_HEADERS, cookie: await fixture.login() }
    assert.equal((await fixture.app.inject({ method: "POST", url, headers: { ...headers, origin: "https://other.example" }, payload })).statusCode, 403)
    for (const file of [csv("bad.xls", "id\n1"), csv("bad.xlsx", "bogus"), csv("bad.csv", "name,Name\na,b"), { name: "bad.csv", content: "???" }]) {
        assert.equal((await fixture.app.inject({ method: "POST", url, headers, payload: { files: [file] } })).statusCode, 400)
    }
    const zip = zipSync({ "xl/big.xml": new Uint8Array(33 * 1024 * 1024) })
    assert.equal((await fixture.app.inject({ method: "POST", url, headers, payload: {
        files: [{ name: "large.xlsx", content: Buffer.from(zip).toString("base64") }],
    } })).statusCode, 400)
    const id = await fixture.createSource(headers.cookie, "ordinary", fixture.createSqliteFile("orders", ["A"]))
    const foreign = await fixture.app.inject({ method: "POST", url: `/api/datasources/${id}/file-import`, headers,
        payload: { files: [orders], revision: 1, tables: [selection(0, "orders")] } })
    assert.equal(foreign.statusCode, 404)
    const path = await fixture.app.inject({ method: "POST", url: "/api/file-import", headers, payload: {
        name: "bad", files: [orders], tables: [selection(0, "orders")], path: "/tmp/elsewhere",
    } })
    assert.equal(path.statusCode, 400)
})

test("workspace saves recheck snapshots and relation metadata after async schema validation", async (t) => {
    const { storage } = await createFixture(t)
    const { sources, workspaces, fileImports } = createApplication(storage)
    const tables = [selection(0, "orders")]
    const { id } = await fileImports.create({ name: "销售", files: [orders], tables })
    const snapshot = await sources.describe(id)
    await sources.updateMetadata(id, { ...snapshot.preferences, access: testAccess(snapshot.tables) })
    const document = workspaceDocumentSchema.parse({
        version: 3, title: "销售",
        queries: [{ id: "orders", datasourceId: id, table: "orders", fields: ["订单"], operation: { id: "data.query", version: 2 } as const, sql: "SELECT \"订单\" FROM orders" }],
        components: [{ id: "list", type: "table", title: "订单", queryId: "orders" }],
    })
    const saved = await workspaces.create(document)
    const describe = sources.describe.bind(sources)
    const changedDuringSave = (error: unknown) => error instanceof ServiceError && error.reason === "file_source_changed"
    const snapshotChange = t.mock.method(sources, "describe", async (id: string) => {
        const checked = await describe(id)
        await fileImports.update(id, { files: [orders], tables: [selection(0, "orders", "replace")], revision: 1 })
        return checked
    })
    await assert.rejects(workspaces.create(document), changedDuringSave)
    assert.deepEqual(workspaces.summaries().map(item => item.id), [saved.id])
    assert.deepEqual(workspaces.requireWorkspace(saved.id), saved)
    snapshotChange.mock.restore()

    const other = createApplication(storage)
    t.mock.method(sources, "describe", async (id: string) => {
        const checked = await describe(id)
        await other.sources.updateMetadata(id, checked.preferences)
        return checked
    })
    await assert.rejects(workspaces.update(saved.id, saved.revision, { ...document, title: "修改" }), changedDuringSave)
    assert.deepEqual(workspaces.requireWorkspace(saved.id), saved)
})

test("Excel error cells identify the sheet and coordinate and cannot be committed as ordinary empty cells", async (t) => {
    const { app, login } = await createFixture(t)
    const headers = { ...WRITE_HEADERS, cookie: await login() }
    const workbook = customersExcel()
    const { unzipSync, strFromU8 } = await import("fflate")
    const entries = unzipSync(Buffer.from(workbook.content, "base64"))
    const worksheet = Object.keys(entries).find((name) => name.endsWith("sheet1.xml"))!
    const text = strFromU8(entries[worksheet]!)
    entries[worksheet] = strToU8(text.replace(/<c r="A2"[^>]*>.*?<\/c>/, '<c r="A2" t="e"><v>#DIV/0!</v></c>'))
    const makeFile = () => ({ ...workbook, content: Buffer.from(zipSync(entries)).toString("base64") })
    const file = makeFile()
    const preview = await app.inject({ method: "POST", url: "/api/file-import/preview", headers, payload: { files: [file] } })
    assert.equal(preview.statusCode, 200, preview.body)
    assert.match(preview.json().warnings.join(" "), /customers.*A2.*#DIV\/0!/)
    assert.deepEqual(
        preview.json().tables.map((item: { sheet: string }) => item.sheet),
        ["spare"],
    )
    const commit = await app.inject({
        method: "POST",
        url: "/api/file-import",
        headers,
        payload: { name: "客户", files: [file], tables: [selection(0, "customers")] },
    })
    assert.equal(commit.statusCode, 400, commit.body)
    const cell = /<c r="A2"[^>]*>.*?<\/c>/
    entries[worksheet] = strToU8(text.replace(cell, '<c r="A2"><f>1+2</f></c>'))
    const missing = await parseFiles([makeFile()], true)
    assert.match(missing.warnings.join(" "), /customers.*A2.*没有缓存结果/)
    entries[worksheet] = strToU8(text.replace(cell, '<c r="A2"><f>1+2</f><v>3</v></c>'))
    const cached = await parseFiles([makeFile()], true)
    assert.deepEqual(cached.warnings, [])
    assert.equal(cached.tables[0]!.rows[0]![0], "3")
})

test("initial all-empty columns learn their first concrete type and tiny nonzero CSV decimals retain their text", async (t) => {
    const { storage } = await createFixture(t)
    const { fileImports, sources } = createApplication(storage)
    const tiny = "0." + "0".repeat(330) + "1"
    const file = csv("month.csv", `id,qty,tiny\n1,,${tiny}\n`)
    const preview = await fileImports.preview([file])
    assert.deepEqual(preview.tables[0]?.columnTypes, ["integer", "unknown", "text"])
    const { id } = await fileImports.create({ name: "月报", files: [file], tables: [selection(0, "month")] })
    await fileImports.update(id, {
        files: [csv("month.csv", `id,qty,tiny\n1,20,${tiny}\n`)],
        tables: [selection(0, "month", "replace")],
        revision: 1,
    })
    const snapshot = await sources.describe(id)
    await sources.updateMetadata(id, { ...snapshot.preferences, access: testAccess(snapshot.tables) })
    const result = await sources.execute({
        id: "q",
        datasourceId: id,
        table: "month",
        fields: ["qty", "tiny"],
        limit: 1,
        offset: 0,
        filters: [],
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT qty, tiny FROM month",
    })
    assert.deepEqual(result, [{ qty: 20, tiny }])
})
