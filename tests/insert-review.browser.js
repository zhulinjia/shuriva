import assert from "node:assert/strict"
import { realpathSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import Database from "better-sqlite3"
import { openSqlEditor } from "./fixtures/sql-editor.js"

// Accept only the two existing SQLite files created by tests/run-browser.mjs
// and tests/browser-fixture.ts. Never derive a ledger path from app settings.
function fixtureFiles(path) {
    const records = realpathSync(path)
    const directory = dirname(records)
    assert.equal(dirname(directory), realpathSync(tmpdir()))
    assert.match(basename(directory), /^shuriva-browser-[a-zA-Z0-9]{6}$/)
    assert.equal(basename(records), "records.sqlite")
    const ledger = join(directory, "app", "shuriva.sqlite")
    assert.equal(realpathSync(ledger), ledger)
    assert.equal(statSync(ledger).nlink, 1)
    return { records, ledger }
}

export default async function insertReview(page, origin) {
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
    page.setDefaultTimeout(10_000)
    const headers = { origin, "x-shuriva-request": "1" }
    const database = origin + "/api/database/"
    const info = async () => (await page.request.get(origin + "/test-info")).json()
    const { records, ledger } = fixtureFiles((await info()).path)
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const target = { datasourceId: source.id, table: "records" }
    const permission = await page.request.post(database + "grant", { headers, data: target })
    assert.equal(permission.status(), 200, await permission.text())
    const { snapshot, revision, status, editor } = await permission.json()
    assert.equal(status, "none")
    assert.equal(revision, null)
    assert.match(snapshot, /^[a-f0-9]{64}$/)
    assert.ok(Number.isSafeInteger(editor.metadataRevision))
    assert.deepEqual(editor.columns, [
        { name: "id", type: "INTEGER" }, { name: "name", type: "TEXT" }, { name: "status", type: "TEXT" },
    ])
    const grant = { operations: ["insert"], columns: ["name"], maxRows: 1 }
    const authorized = await page.request.post(database + "authorize", {
        headers, data: { ...target, grant, revision, snapshot, metadataRevision: editor.metadataRevision, confirmed: true },
    })
    assert.equal(authorized.status(), 200, await authorized.text())
    const active = await authorized.json()
    assert.ok(active.revision)
    assert.deepEqual(active, { status: "active", revision: active.revision, grant })
    const form = { keyField: "id", operations: ["insert"], fields: [{ field: "name", label: "姓名", required: true }] }
    const created = await page.request.post(origin + "/api/workspaces", {
        headers, data: {
            version: 3, title: "新增核对",
            queries: [{ id: "q", ...target, fields: ["id", "name", "status"], operation: { id: "data.query", version: 2 }, identity: "id",
                sql: "SELECT id, name, status FROM records ORDER BY id" }],
            components: [{ id: "table", type: "table", title: "原始记录", queryId: "q", form }],
        },
    })
    assert.equal(created.status(), 201, await created.text())
    const workspace = await created.json()
    const errors = []
    const calls = []
    const executions = []
    const confirmed = []
    const expected = [[1, "Alpha", "new"], [2, "Beta", "done"], [3, "Gamma", "new"]]
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => {
        if (!request.url().startsWith(database)) return
        calls.push(request.method() + " " + request.url().slice(database.length))
        if (request.url() === database + "execute") executions.push(request.postDataJSON().executionId)
    })

    function verify() {
        const db = new Database(records, { readonly: true, fileMustExist: true })
        try {
            assert.deepEqual(db.prepare("SELECT id, name, status FROM records ORDER BY id").raw().all(), expected)
        } finally { db.close() }
        assert.deepEqual(executions, confirmed)
    }
    function receipt(executionId, state, loseReceipt = false) {
        const db = new Database(ledger, { readonly: !loseReceipt, fileMustExist: true })
        try {
            if (loseReceipt) {
                // Fault injection changes only the final receipt, never the source records or an executable proposal.
                assert.ok(state === "succeeded" || state === "cancelled")
                const changed = db.prepare(`UPDATE database_approvals SET state = 'unknown'
                    WHERE id = ? AND source = ? AND operation = 'insert' AND count = 1 AND state = ? AND proposal IS NULL`)
                    .run(executionId, source.id, state)
                assert.equal(changed.changes, 1)
            }
            const saved = db.prepare("SELECT state, updated FROM database_approvals WHERE id = ?").get(executionId)
            assert.equal(saved.state, loseReceipt ? "unknown" : state)
            const review = db.prepare("SELECT outcome FROM database_insert_reviews WHERE approval = ?").get(executionId)
            assert.equal(review?.outcome, state.startsWith("reviewed_") ? state.slice(9) : undefined)
            return saved.updated
        } finally { db.close() }
    }
    const button = name => page.getByRole("button", { name, exact: true })
    const dialog = page.getByRole("dialog")
    const confirm = "确认新增 1 条"
    const responseFor = path => page.waitForResponse(r => r.url() === database + path && r.request().method() === "POST")
    async function click(label, path, status = 200) {
        const [response] = await Promise.all([responseFor(path), button(label).click()])
        assert.equal(response.status(), status, await response.text())
        return { data: await response.json(), input: response.request().postDataJSON() }
    }
    const table = page.getByRole("region", { name: "原始记录" })
    await page.goto(origin + "/community?workspace=" + workspace.id)
    await table.getByText("Alpha", { exact: true }).waitFor()

    async function checkReview(sql) {
        const name = sql ? "InsertedOnce" : "NotInserted"
        const text = sql ? "INSERT INTO records(name) VALUES ('InsertedOnce')" : name
        const preview = sql ? "预览结果或影响" : "预览修改"
        const field = sql ? dialog.getByLabel("SQL 语句") : dialog.getByRole("textbox", { name: /姓名/ })
        if (sql) await openSqlEditor(page)
        else await button("新增记录").click()
        await field.fill(text)
        const first = await click(preview, "prepare")
        const { executionId } = first.data
        assert.equal(first.data.operation, "insert")
        assert.equal(first.data.count, 1)
        assert.equal(first.data.highRisk, false)
        assert.equal(first.data.priorInsertAt, undefined)
        assert.deepEqual(first.data.changes, [{ before: null, after: { name } }])
        await button(confirm).waitFor()
        verify()
        if (sql) {
            confirmed.push(executionId)
            const executed = await click(confirm, "execute")
            assert.equal(executed.input.confirmed, true)
            assert.equal(executed.data.state, "succeeded")
            expected.push([4, name, null])
            await dialog.getByText("已新增 1 条记录。").waitFor()
            await button("返回编辑").click()
        } else {
            // Leave no matching business row for the "absent" review.
            assert.equal((await click("取消写入", "cancel")).data.state, "cancelled")
            await dialog.waitFor({ state: "hidden" })
            await button("新增记录").click()
            await field.fill(text)
        }
        verify()
        receipt(executionId, sql ? "succeeded" : "cancelled", true)
        async function reviewPending() {
            const [review, blocked] = await Promise.all([responseFor("insert-review"), click(preview, "prepare", 409)])
            assert.equal(blocked.data.code, "insert_unresolved")
            assert.deepEqual(blocked.input, first.input)
            assert.equal(review.status(), 200, await review.text())
            assert.deepEqual(review.request().postDataJSON(), first.input)
            const ticket = await review.json()
            assert.equal(ticket.executionId, executionId)
            assert.equal(ticket.datasourceId, source.id)
            assert.equal(ticket.table, target.table)
            assert.equal("legacy" in ticket, false)
            assert.equal("token" in ticket, false)
            await dialog.getByText("核对上次新增", { exact: true }).waitFor()
            assert.ok((await dialog.innerText()).includes(executionId))
            assert.equal(await button(confirm).count(), 0)
            return ticket
        }
        await reviewPending()
        const beforeDismiss = calls.length
        await button("暂不登记").click()
        await field.waitFor()
        assert.equal(await field.inputValue(), text)
        assert.equal(calls.length, beforeDismiss)
        receipt(executionId, "unknown")
        verify()
        const ticket = await reviewPending()
        const start = calls.length
        const register = "登记核对结果"
        const choice = dialog.getByLabel("核对结果")
        const tableName = dialog.getByLabel("确认表名")
        assert.equal(await choice.inputValue(), "")
        assert.ok(await button(register).isDisabled())
        await choice.selectOption({ label: sql ? "已写入" : "未写入" })
        await tableName.fill("other")
        assert.ok(await button(register).isDisabled())
        await tableName.fill("records")
        assert.ok(await button(register).isEnabled())
        assert.equal(await button(confirm).count(), 0)
        receipt(executionId, "unknown")
        verify()
        const outcome = sql ? "present" : "absent"
        const result = await click(register, "reconcile")
        assert.deepEqual(result.input, {
            executionId, reviewToken: ticket.reviewToken, expiresAt: ticket.expiresAt,
            outcome, input: first.input, confirmed: true, tableConfirmation: target.table,
        })
        assert.deepEqual(result.data, { executionId, outcome })
        await field.waitFor()
        await dialog.getByText(sql ? /已登记为已写入/ : /已登记为未写入/).waitFor()
        assert.equal(await field.inputValue(), text)
        await button(preview).waitFor()
        assert.equal(await button(confirm).count(), 0)
        assert.deepEqual(calls.slice(start), ["POST reconcile"])
        const reviewedAt = receipt(executionId, "reviewed_" + outcome)
        verify()

        // Recording a conclusion grants no write. Even the absent case needs
        // another explicit preview and a distinct confirmation.
        const next = await click(preview, "prepare")
        assert.deepEqual(next.input, first.input)
        assert.notEqual(next.data.executionId, executionId)
        await button(confirm).waitFor()
        const warning = dialog.getByRole("alert").filter({ hasText: /可能产生重复数据/ })
        const repeatTable = dialog.getByLabel(/请输入表名/)
        if (sql) {
            assert.ok(Number.isSafeInteger(next.data.priorInsertAt))
            assert.equal(next.data.priorInsertAt, reviewedAt)
            assert.equal(next.data.highRisk, true)
            await warning.waitFor()
            assert.equal(await repeatTable.inputValue(), "")
            assert.ok(await button(confirm).isDisabled())
            await repeatTable.fill("other")
            assert.ok(await button(confirm).isDisabled())
            await repeatTable.fill(target.table)
            assert.ok(await button(confirm).isEnabled())
        } else {
            assert.equal(next.data.priorInsertAt, undefined)
            assert.equal(next.data.highRisk, false)
            assert.equal(await warning.count(), 0)
            assert.equal(await repeatTable.count(), 0)
            assert.ok(await button(confirm).isEnabled())
        }
        verify()
        const cancelled = await click("取消写入", "cancel")
        assert.equal(cancelled.data.executionId, next.data.executionId)
        assert.equal(cancelled.data.state, "cancelled")
        if (sql) {
            await field.waitFor()
            await page.keyboard.press("Escape")
        }
        await dialog.waitFor({ state: "hidden" })
        verify()
    }

    await checkReview(true)
    if (await button("收起 AI").isVisible()) await button("收起 AI").click()
    await table.getByText("InsertedOnce", { exact: true }).waitFor()
    await checkReview(false)
    assert.equal(calls.filter(call => call === "POST reconcile").length, 2)
    assert.equal(confirmed.length, 1)
    assert.equal((await info()).generationRequests, 0)
    assert.deepEqual(errors, [])
}
