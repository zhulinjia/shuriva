import assert from "node:assert/strict"
import { realpathSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname } from "node:path"
import Database from "better-sqlite3"
import { openSqlEditor } from "./fixtures/sql-editor.js"

export default async function grantStatus(initialPage, origin) {
    const context = await initialPage.context().browser().newContext()
    try {
        await verify(await context.newPage(), origin)
    } finally { await context.close() }
}

async function verify(page, origin) {
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
    page.setDefaultTimeout(10_000)
    const headers = { origin, "x-shuriva-request": "1" }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const info = async () => (await page.request.get(origin + "/test-info")).json()
    // DDL is only allowed in the disposable records.sqlite created by the browser runner.
    const path = realpathSync((await info()).path)
    assert.equal(dirname(dirname(path)), realpathSync(tmpdir()))
    assert.match(basename(dirname(path)), /^shuriva-browser-[a-zA-Z0-9]{6}$/)
    assert.equal(basename(path), "records.sqlite")
    assert.equal(statSync(path).nlink, 1)
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const resource = origin + "/api/datasources/" + source.id
    const target = { datasourceId: source.id, table: "records" }
    const database = origin + "/api/database/"
    const created = await page.request.post(origin + "/api/workspaces", {
        headers, data: {
            version: 2, title: "写入权限核对",
            queries: [{ id: "q", ...target, fields: ["id", "name", "status"], orderBy: { field: "id", direction: "asc" } }],
            components: [{ id: "table", type: "table", title: "原始记录", queryId: "q" }],
        },
    })
    assert.equal(created.status(), 201, await created.text())
    const workspace = await created.json()
    const errors = []
    const requests = []
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => {
        if (request.url().startsWith(database)) requests.push(request.url().slice(database.length))
        if (request.url() === resource + "/schema") requests.push("schema")
    })
    // Only prepare and cancel. Even a regression that dispatches an execution must not reach SQLite.
    await page.route(database + "execute", route => route.abort())
    let renamed = false
    function unchanged() {
        assert.ok(!requests.includes("execute"))
        const db = new Database(path, { readonly: true, fileMustExist: true })
        try {
            const read = renamed ? "SELECT id, name, status FROM records_old ORDER BY id" :
                "SELECT id, name, status FROM records ORDER BY id"
            assert.deepEqual(db.prepare(read).raw().all(), [
                [1, "Alpha", "new"], [2, "Beta", "done"], [3, "Gamma", "new"],
            ])
        } finally { db.close() }
    }

    const button = name => page.getByRole("button", { name, exact: true })
    const dialog = page.getByRole("dialog")
    const panel = dialog.getByRole("group", { name: /表权限.*records/ })
    const checkbox = name => panel.getByRole("checkbox", { name, exact: true })
    const scope = panel.getByLabel("行范围")
    const value = panel.getByLabel("范围值")
    const maxRows = panel.getByLabel("单次最多影响行数")
    const statement = "UPDATE records SET name='NeverSubmitted' WHERE id=2"
    const sql = dialog.getByLabel("SQL 语句")
    const preview = "预览结果或影响"
    let metadataRevision
    let snapshot
    async function click(label, action, status = 200) {
        const [response] = await Promise.all([
            page.waitForResponse(r => r.url() === database + action && r.request().method() === "POST"),
            button(label).click(),
        ])
        assert.equal(response.status(), status, await response.text())
        return { input: response.request().postDataJSON(), data: await response.json() }
    }
    async function open(status, revision, grant = null, trigger = "表权限") {
        const beforeOpen = requests.length
        const expected = trigger === "表权限" ? ["inspect", "grant"] : ["grant"]
        const result = typeof trigger === "string" ? await click(trigger, "grant") : await broadcast(trigger)
        assert.deepEqual(result.input, target)
        metadataRevision = result.data.editor?.metadataRevision
        snapshot = result.data.snapshot
        // The permission decision and displayed fields must come from the same snapshot.
        const db = new Database(path, { readonly: true, fileMustExist: true })
        let columns
        try {
            columns = db.pragma("table_info(records)").map(({ name, type }) => ({ name, type }))
        } finally { db.close() }
        if (renamed) {
            assert.deepEqual(columns, [])
            assert.deepEqual(result.data, { status, grant: null, revision })
            await panel.getByRole("alert").first().waitFor()
            assert.deepEqual(requests.slice(beforeOpen), expected)
            assert.equal(await panel.locator("input,select,textarea").count(), 0)
            assert.equal(await button("重新授权").count(), 0)
            assert.equal(await button("确认表权限").count(), 0)
            assert.ok(await button("撤销表权限").isEnabled())
            return
        }
        assert.match(snapshot, /^[a-f0-9]{64}$/)
        assert.ok(Number.isSafeInteger(metadataRevision))
        assert.deepEqual(result.data, { status, grant, revision, snapshot, editor: { columns, metadataRevision } })
        const label = { none: "未授权", active: "授权有效", stale: "授权已失效" }[status]
        await panel.getByText(label).first().waitFor()
        assert.deepEqual(requests.slice(beforeOpen), expected)
        for (const [name, operation] of [["新增", "insert"], ["更新", "update"], ["删除", "delete"]]) {
            assert.equal(await checkbox(name).isChecked(), grant?.operations.includes(operation) ?? false)
        }
        for (const { name } of columns) {
            assert.equal(await checkbox(name).isChecked(), grant?.columns.includes(name) ?? false)
        }
        assert.equal(await scope.inputValue(), grant?.scope?.field ?? "")
        assert.equal(await maxRows.inputValue(), String(grant?.maxRows ?? 1))
        if (grant?.scope) assert.equal(await value.inputValue(), grant.scope.value)
        else assert.equal(await value.count(), 0)
        assert.equal(await button("撤销表权限").count(), status === "none" ? 0 : 1)
        if (status === "stale") {
            await panel.getByRole("alert").filter({ hasText: /授权已失效/ }).waitFor()
            assert.ok(await button("重新授权").isDisabled())
            assert.doesNotMatch(await panel.innerText(), /done/)
        }
    }
    async function save(label, revision, grant) {
        const { data, input } = await click(label, "authorize")
        assert.deepEqual(input, { ...target, revision, grant, confirmed: true,
            ...(metadataRevision === undefined ? {} : { metadataRevision }),
            ...(grant ? { snapshot } : {}) })
        assert.ok(data.revision && data.revision !== revision)
        assert.deepEqual(data, { status: grant ? "active" : "none", grant, revision: data.revision })
        await panel.waitFor({ state: "hidden" })
        assert.equal(await sql.inputValue(), statement)
        unchanged()
        return data.revision
    }
    async function checkPreview() {
        const { data } = await click(preview, "prepare")
        assert.equal(data.operation, "update")
        assert.equal(data.count, 1)
        assert.equal(data.changes[0].before.name, "Beta")
        await button("确认更新 1 条").waitFor()
        unchanged()
        const cancelled = await click("取消写入", "cancel")
        assert.equal(cancelled.data.executionId, data.executionId)
        assert.equal(cancelled.data.state, "cancelled")
        await sql.waitFor()
    }
    async function rejectStaleEditor(revision, grant, latestMetadata) {
        const oldSnapshot = snapshot
        await maxRows.fill("3")
        const conflict = await click("确认表权限", "authorize", 409)
        assert.deepEqual(conflict.input, {
            ...target, revision, metadataRevision, snapshot, confirmed: true, grant: { ...grant, maxRows: 3 },
        })
        assert.equal(conflict.data.code, "database_grant_changed")
        await panel.getByRole("alert").filter({ hasText: /已变化/ }).waitFor()
        assert.equal(await panel.getByText("授权有效", { exact: true }).count(), 0)
        assert.equal(await panel.locator("input,select,textarea").count(), 0)
        assert.equal(await panel.getByRole("button").count(), 2)
        assert.ok(await panel.getByRole("button", { name: "取消", exact: true }).isVisible())
        await open("stale", revision, null, "重新核对")
        assert.equal(metadataRevision, latestMetadata)
        assert.notEqual(snapshot, oldSnapshot)
        unchanged()
    }
    async function updateDescription(description, owner = page) {
        const { preferences } = await (await owner.request.get(resource + "/schema")).json()
        assert.equal(metadataRevision, preferences.revision)
        const old = preferences.tables.find(t => t.name === target.table)
        const tables = [...preferences.tables.filter(t => t !== old),
            { name: target.table, description, columns: old?.columns ?? [] }]
        const response = await owner.request.put(resource + "/metadata", { headers, data: { ...preferences, tables } })
        assert.equal(response.status(), 200, await response.text())
        const updated = await response.json()
        assert.ok(updated.revision > preferences.revision)
        assert.deepEqual(updated, { ...preferences, revision: updated.revision, tables })
        return updated
    }
    async function broadcast(tab) {
        const [response] = await Promise.all([
            page.waitForResponse(r => r.url() === database + "grant" && r.request().method() === "POST"),
            tab.evaluate(id => {
                const channel = new BroadcastChannel("shuriva.source.preferences")
                channel.postMessage({ kind: "descriptions", id })
                channel.close()
            }, source.id),
        ])
        assert.equal(response.status(), 200, await response.text())
        return { input: response.request().postDataJSON(), data: await response.json() }
    }
    async function changeDescription(description, revision, openGrant) {
        if (openGrant) await open("active", revision, openGrant)
        const updated = await updateDescription(description)
        if (openGrant) {
            // A grant editor opened before the metadata update must not overwrite the new scope.
            await rejectStaleEditor(revision, openGrant, updated.revision)
            return
        }
        const blocked = await click(preview, "prepare", 403)
        assert.equal(blocked.data.code, "database_grant_stale")
        assert.doesNotMatch(JSON.stringify(blocked.data), /done|Beta/)
        assert.equal(await button("确认更新 1 条").count(), 0)
        await open("stale", revision)
        assert.equal(metadataRevision, updated.revision)
        unchanged()
    }

    await page.goto(origin + "/community?workspace=" + workspace.id)
    await page.getByRole("region", { name: "原始记录" }).getByText("Beta", { exact: true }).waitFor()
    await openSqlEditor(page)
    await sql.fill(statement)
    await click(preview, "prepare", 403)
    await open("none", null)
    const scoped = { operations: ["update"], columns: ["name"], scope: { field: "status", value: "done" }, maxRows: 2 }
    async function grantScoped(revision) {
        await checkbox("更新").check()
        await checkbox("name").check()
        await scope.selectOption("status")
        await value.fill("done")
        await maxRows.fill("2")
        return save(revision ? "重新授权" : "确认表权限", revision, scoped)
    }
    const initial = await grantScoped(null)
    await open("active", initial, scoped)
    await panel.getByRole("button", { name: "取消", exact: true }).click()
    await checkPreview()

    // A description update announced by another tab invalidates the live panel before the next save.
    await open("active", initial, scoped)
    const priorSnapshot = snapshot
    const other = await page.context().newPage()
    try {
        await other.goto(origin + "/test-info")
        const updated = await updateDescription("跨标签页说明", other)
        await open("stale", initial, null, other)
        assert.equal(metadataRevision, updated.revision)
        assert.notEqual(snapshot, priorSnapshot)
        assert.equal(await sql.inputValue(), statement)
        unchanged()
    } finally { await other.close() }
    const first = await grantScoped(initial)

    // Another device edits only the description. This tab receives no cache notification.
    await changeDescription("记录说明一", first, scoped)
    await checkbox("更新").check()
    await checkbox("name").check()
    const fresh = { operations: ["update"], columns: ["name"], maxRows: 1 }
    const second = await save("重新授权", first, fresh)
    await open("active", second, fresh)
    await panel.getByRole("button", { name: "取消", exact: true }).click()
    await checkPreview()

    // A stale grant can also be revoked directly without bringing its old scope back.
    await changeDescription("记录说明二", second)
    const revoked = await save("撤销表权限", second, null)
    const denied = await click(preview, "prepare", 403)
    assert.notEqual(denied.data.code, "database_grant_stale")
    await open("none", revoked)

    await checkbox("更新").check()
    await checkbox("name").check()
    const beforeAlter = await save("确认表权限", revoked, fresh)
    await open("active", beforeAlter, fresh)
    const priorMetadata = metadataRevision
    const fixture = new Database(path, { fileMustExist: true })
    try {
        const original = fixture.pragma("table_info(records)")
        fixture.exec("ALTER TABLE records ADD COLUMN qa_marker TEXT")
        try {
            // A direct schema change does not increment Shuriva's metadata revision.
            await rejectStaleEditor(beforeAlter, fresh, priorMetadata)
            assert.equal(await checkbox("qa_marker").isChecked(), false)
            await checkbox("更新").check()
            await checkbox("name").check()
            const rebound = await save("重新授权", beforeAlter, fresh)
            await open("active", rebound, fresh)
            await panel.getByRole("button", { name: "取消", exact: true }).click()
            await checkPreview()
            await page.keyboard.press("Escape")
            await dialog.waitFor({ state: "hidden" })

            fixture.exec("ALTER TABLE records RENAME TO records_old")
            renamed = true
            try {
                // The old identifier must reach its existing grant, never authorize the new table.
                await openSqlEditor(page)
                await sql.fill(statement)
                const inspected = await click("检查 SQL", "inspect")
                assert.equal(inspected.data.table, "records")
                assert.equal(inspected.data.operation, "update")
                await open("stale", rebound)
                await save("撤销表权限", rebound, null)
            } finally {
                fixture.exec("ALTER TABLE records_old RENAME TO records")
                renamed = false
            }
        } finally {
            fixture.exec("ALTER TABLE records DROP COLUMN qa_marker")
        }
        assert.deepEqual(fixture.pragma("table_info(records)"), original)
    } finally { fixture.close() }
    assert.equal(requests.filter(action => action === "authorize").length, 9)
    assert.equal(requests.filter(action => action === "cancel").length, 3)
    unchanged()
    assert.equal((await info()).generationRequests, 0)
    assert.deepEqual(errors, [])
}
