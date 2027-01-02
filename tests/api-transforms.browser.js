import assert from "node:assert/strict"
import { button, by, editor, headers, region, runTransformScenario } from "./fixtures/transform-editor.js"
import { proposals } from "./fixtures/transform-proposals.ts"

export default function apiTransforms(page, origin) {
    return runTransformScenario(page, origin, async () => {
        async function post(path, data) {
            const response = await page.request.post(origin + "/api/" + path, { headers: { ...headers, origin }, data })
            assert.ok(response.ok(), await response.text())
            return response.json()
        }
        const info = await (await page.request.get(origin + "/test-info")).json()
        const { id } = await post("datasources/api", { revision: 0, source: {
            name: "本地目录", engine: "rest", endpoint: new URL(info.provider).origin + "/fixture-api", auth: { kind: "none" },
            operations: [{ id: "catalog", name: "商品", enabled: true, ai: true, automatic: true, kind: "read",
                method: "GET", path: "/single", inputs: [], page: { kind: "none" }, result: ["items"],
                fields: [{ key: "name", type: "string", path: ["name"] }] }],
        } })
        const { revisions } = await (await page.request.get(origin + "/api/datasources/" + id + "/api")).json()
        const initial = await post("workspaces", { version: 3, title: "接口展示脚本",
            queries: [{ id: "q", datasourceId: id, table: "catalog", fields: ["name"], sql: "SELECT name FROM catalog",
                operation: { id: "data.query", version: 2 }, api: { revision: revisions.catalog }, limit: 1 }],
            components: [{ id: "list", type: "table", title: "处理列表", queryId: "q" }],
        })
        const reads = []
        page.on("request", req => {
            if (req.url().endsWith("/api/workspaces/api/read")) reads.push(req.postDataJSON())
        })
        const edit = editor(page, origin + "/api/workspaces/" + initial.id, initial)
        const table = region(page, "处理列表")
        const shown = by(table, "cell", "=safe-2")
        await page.goto(origin + "/community?workspace=" + initial.id)
        await by(table, "cell", "商品").waitFor()
        const saved = await edit.apply(proposals.length)
        assert.ok(reads[1].snapshotId)
        await shown.waitFor()
        const start = reads.length
        await edit.open("处理列表", "name")
        await button(edit.dialog, "暂停脚本").click()
        await edit.dialog.getByRole("status").filter({ hasText: "脚本已暂停" }).waitFor()
        await edit.cancel()
        await by(table, "cell", "已暂停处理").waitFor()
        await edit.open("处理列表", "name")
        await edit.loaded(proposals.length.source)
        await edit.preview()
        await edit.activate.click()
        await edit.dialog.waitFor({ state: "hidden" })
        await shown.waitFor()
        const renewed = reads.slice(start)
        assert.ok(renewed.length >= 2)
        assert.ok(renewed.every(r => r.snapshotId && r.snapshotId === renewed[0].snapshotId && !r.automatic && !r.refresh))
        await edit.open("处理列表", "name")
        await button(edit.dialog, "移除脚本").click()
        await edit.write(button(edit.dialog, "确认移除"))
        await by(table, "cell", "商品").waitFor()
        await button(page, "版本历史").click()
        const history = by(page, "dialog", "版本历史")
        await button(history, "查看版本 " + saved.revision).click()
        const preview = region(history, "处理列表")
        await button(preview, "读取数据").click()
        await by(preview, "cell", "待确认处理").waitFor()
        await button(preview, "预览脚本 · 处理列表").click()
        await by(preview, "cell", "=safe-2").waitFor()
        assert.ok(reads.at(-1).snapshotId)
        assert.equal(reads.at(-1).scope.kind, "version")
        await button(preview, "下一页").click()
        await by(preview, "cell", "待确认处理").waitFor()
    })
}
