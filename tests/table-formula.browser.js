import assert from "node:assert/strict"
import { openTable } from "./fixtures/table-page.js"

export default async function retiredColumnInputs(page, origin) {
    const { id, cell, errors } = await openTable(page, origin)
    const url = origin + "/api/workspaces/" + id
    const headers = { origin, "x-shuriva-request": "1" }
    const saved = await (await page.request.get(url)).json()
    for (const patch of [{ displayPlan: { version: 1, rules: [] } }, { format: "badge" },
        { dictionary: [{ value: "done", label: "完成" }] }, { rules: [] }, { formula: "1+1" }]) {
        const document = structuredClone(saved.document)
        document.components[0].columns = [{ field: "status", label: "状态", ...patch }]
        const response = await page.request.put(url, { headers, data: { revision: saved.revision, document } })
        assert.equal(response.status(), 400)
    }
    const current = await (await page.request.get(url)).json()
    assert.equal(current.revision, saved.revision)
    assert.deepEqual(current.document, saved.document)
    await page.reload()
    await cell("done").waitFor()
    assert.deepEqual(errors, [])
}
