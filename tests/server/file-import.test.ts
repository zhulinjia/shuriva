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
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const csv = (name: string, data: string) => ({ name, content: Buffer.from(data).toString("base64") })
const orders = csv("orders.csv", '\uFEFF订单,客户编码,金额,备注\r\nA,001,25.5,"blue,green"\r\nB,002,12.5,"line1\nline2"\r\nC,099,3.5,\r\n')
const selection = (fileIndex: number, sheet: string, mode: "add" | "replace" = "add") => ({ fileIndex, sheet, table: sheet, mode })

test("rule confirmation cannot cross a CSV replacement that preserves the table fingerprint", async t => {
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
    const rule = { id: randomUUID(), table: "orders", field: "status", label: "订单状态", aliases: ["销售状态"],
        description: "订单当前所处的阶段", status: "confirmed", fingerprint }
    const save = (expectedFileRevision?: number) => app.inject({ method: "PUT", url: url + "/metadata", headers,
        payload: { ...before.preferences, expectedFileRevision, semantics: [rule] } })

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
    assert.deepEqual((await read()).preferences.semantics, [rule])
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
        payload: { ...latest.preferences, expectedFileRevision: latest.fileRevision, relations: [relation] } })
    assert.equal(prefs.statusCode, 200, prefs.body)
    const query = {
        id: "orders", datasourceId: id, table: "orders", fields: ["订单", "CustomerName"],
        lookup: { relationId: relation.id, fields: [{ field: "姓名", as: "CustomerName" }] },
    }
    const workspace = await post("/api/workspaces", {
        version: 2, title: "销售", queries: [query],
        components: [{ id: "list", type: "table", title: "订单", queryId: "orders" }],
    })
    assert.equal(workspace.statusCode, 201, workspace.body)
    const aliasConflict = await update([csv("orders.csv", "订单,客户编码,金额,备注,customername\nA,001,25.5,hello,existing")],
        [selection(0, "orders", "replace")], 2)
    assert.equal(aliasConflict.statusCode, 409)
    assert.match(aliasConflict.json().error, /CustomerName/)
    const afterConflict = await post("/api/workspaces/preview", { document: workspace.json().document, componentId: "list" })
    assert.equal(afterConflict.statusCode, 200, afterConflict.body)
    assert.equal(afterConflict.json().rows.length, 3)
    assert.equal(afterConflict.json().rows[0].CustomerName, "王五")
    const badKeys = await update([csv("customers.csv", "编码,姓名\n001,王五\n001,赵六")], [selection(0, "customers", "replace")], 2)
    assert.ok([400, 409].includes(badKeys.statusCode), badKeys.body)
    assert.deepEqual(names(), ["王五", "李四"])
    const addition = await update([csv("stores.csv", "店铺\n甲")], [selection(0, "stores")], 2)
    assert.equal(addition.statusCode, 200, addition.body)
    assert.equal(addition.json().fileRevision, 3)
    const repeatedSheet = await update([orders], ["copies", "more"].map((table) => ({ ...selection(0, "orders"), table })), 3)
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
    const document = workspaceDocumentSchema.parse({
        version: 2, title: "销售",
        queries: [{ id: "orders", datasourceId: id, table: "orders", fields: ["订单"] }],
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
    const { parseFiles } = await import("../../server/datasources/files/parser.js")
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
    const result = await sources.execute({
        id: "q",
        datasourceId: id,
        table: "month",
        fields: ["qty", "tiny"],
        limit: 1,
        offset: 0,
        filters: [],
    })
    assert.deepEqual(result, [{ qty: 20, tiny }])
})
