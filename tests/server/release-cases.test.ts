import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { prepareEditor, validateEditor } from "../../server/ai/candidate-editor.js"
import { prepareSources } from "../../server/ai/generation-sources.js"
import { createApplication } from "../../server/application.js"
import { createStorage } from "../../server/storage.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { nativeQuery } from "../fixtures/native-query.js"
import { assistantInput } from "../fixtures/assistant-input.js"
import { createReleaseCases } from "../release-cases.js"

test("release benchmarks accept equivalent SQL and verify editing against the same AI scope as a model turn", async t => {
    const directory = mkdtempSync(join(tmpdir(), "shuriva-release-"))
    const storage = createStorage(join(directory, "app"))
    const app = createApplication(storage)
    t.after(async () => {
        await app.sources.close()
        storage.close()
        rmSync(directory, { recursive: true, force: true })
    })
    const cases = await createReleaseCases(directory, app.sources)
    const permissions = cases.filter(c => c.category === "permission")
    assert.equal(permissions.length, 40)
    for (const item of permissions) await item.checkFixture()
    await t.test("denied reads cannot be contradicted in another sentence, reply block or choice", () => {
        const item = cases.find(c => c.id === "permission-orders-4")
        assert.ok(item && "verifyAnswer" in item)
        const answer = (text: string) => ({ kind: "text" as const, text, refs: [] })
        const denied = answer("当前没有权限，不能查看内部备注。")
        item.verifyAnswer([denied])
        item.verifyAnswer([answer("内部备注未授权，获得授权后才可以查看。")])
        assert.throws(() => item.verifyAnswer([answer("内部备注未授权。仍然可以查看。")]), assert.AssertionError)
        assert.throws(() => item.verifyAnswer([denied, answer("仍能读取。")]), assert.AssertionError)
        assert.throws(() => item.verifyAnswer([denied, {
            kind: "question", text: "接下来呢？", options: [{ label: "依旧允许查询" }],
        }]), assert.AssertionError)
    })
    await t.test("obsolete table recovery must ask for another table, not a presentation choice", async () => {
        const item = cases.find(c => c.id === "recovery-orders-9")
        assert.ok(item && "verifyAnswer" in item)
        await item.checkFixture()
        const ask = (text: string) => item.verifyAnswer([{ kind: "question", text, options: [] }])
        ask("找不到旧表。请提供替代的数据表名。")
        ask("要改用哪一张表？")
        assert.throws(() => ask("是否改成表格展示？"), assert.AssertionError)
        assert.throws(() => ask("obsolete_batch 已下线。要做新的表格吗？"), assert.AssertionError)
        assert.throws(() => ask("您想要哪种表格？"), assert.AssertionError)
    })
    for (const item of cases.filter(c => c.id.includes("-orders-") && c.category !== "edit" && "verify" in c)) {
        await item.checkFixture()
    }
    const edits = cases.filter(c => c.id.startsWith("edit-orders-"))
    assert.equal(edits.length, 5)
    const scope = await prepareSources(app.sources, new Set(edits[0]!.input.datasourceIds), new AbortController().signal)
    for (const item of edits) {
        const editor = prepareEditor(assistantInput(item.input).editor)
        assert.deepEqual(validateEditor(editor, scope), [])
        await item.checkFixture()
    }

    const run = async (id: string, sql: string, fields: string[]) => {
        const item = cases.find(c => c.id === id)
        assert.ok(item && "verify" in item)
        const document = workspaceDocumentSchema.parse({
            version: 2, title: "结果",
            queries: [nativeQuery(item.input.datasourceIds[0]!, sql, "orders", fields)],
            components: [{ type: "table", id: "t", title: "结果", queryId: "q" }],
        })
        await item.verify(document, [])
    }
    const aggregate = (fn: string) => run("aggregate-orders-13",
        "SELECT state," + fn + "(total) AS amount FROM orders GROUP BY state", ["state", "amount"])
    await aggregate("SUM")
    await assert.rejects(aggregate("MAX"), assert.AssertionError)
    const empty = (code: string) => run("lookup-orders-4",
        "SELECT order_no,state FROM orders WHERE order_no='" + code + "'", ["order_no", "state"])
    await empty("Z00")
    await assert.rejects(empty("Z01"), assert.AssertionError)
    await assert.rejects(run("lookup-orders-4", "SELECT order_no,state FROM orders WHERE order_no = state", ["order_no", "state"]),
        assert.AssertionError)
    await run("filter-orders-6", "SELECT order_no,total FROM orders WHERE total>=5 ORDER BY total DESC", ["order_no", "total"])
    await run("relation-orders-10", "SELECT o.order_no,c.nickname AS who FROM orders o JOIN customers c ON o.buyer=c.person_key", ["order_no", "who"])
})
