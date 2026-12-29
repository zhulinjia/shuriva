import assert from "node:assert/strict"
import { openTable } from "./fixtures/table-page.js"

export default async function tableHistory(page, origin) {
    const { id, button, errors } = await openTable(page, origin)
    const endpoint = origin + "/api/workspaces/" + id
    const { document, revision } = await (await page.request.get(endpoint)).json()
    // Predicates in the saved SQL do not consume slots reserved for interactive filters.
    const conditions = Array.from({ length: 20 }, (_, i) => "id > " + (-i)).join(" AND ")
    document.queries[0].sql = "SELECT id, name, status FROM records WHERE " + conditions + " ORDER BY id"
    const update = await page.request.put(endpoint, {
        headers: { origin, "x-shuriva-request": "1" }, data: { document, revision },
    })
    assert.equal(update.status(), 200, await update.text())
    await page.reload()
    await page.getByRole("cell", { name: "Alpha" }).waitFor()
    const layout = page.waitForResponse(endpoint + "/versions/preview")
    const query = page.waitForResponse((response) => response.url() === endpoint + "/versions/query"
        && response.request().headers()["x-shuriva-page-info"] === "1")
    await button("版本历史").click()
    const history = page.getByRole("dialog", { name: "版本历史" })
    await history.getByRole("cell", { name: "Alpha" }).waitFor()
    assert.ok(!Object.hasOwn(await (await layout).json(), "displayColumns"))
    const response = await query
    const readId = response.request().headers()["x-shuriva-version-read"]
    assert.ok(readId)
    const { versionDisplay } = await response.json()
    assert.equal(versionDisplay.readId, readId)
    assert.ok(!Object.hasOwn(versionDisplay, "columns"))
    assert.equal(versionDisplay.componentId, "list")
    assert.equal(await history.getByRole("button", { name: "自动刷新" }).count(), 0)
    assert.equal(await history.getByRole("button", { name: "立即刷新" }).count(), 0)
    const reads = []
    page.on("request", (request) => {
        if (request.url() === endpoint + "/versions/query") reads.push(request.postDataJSON())
    })
    const search = history.getByRole("searchbox", { name: "搜索表格" })
    await search.fill("Alpha")
    await search.press("Enter")
    await history.getByRole("cell", { name: "Beta" }).waitFor({ state: "hidden" })
    await history.getByRole("cell", { name: "Alpha" }).waitFor()
    assert.deepEqual(reads.at(-1).params.table.search, { fields: ["id", "name", "status"], value: "Alpha" })
    assert.deepEqual(errors, [])
}
