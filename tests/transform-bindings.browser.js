import assert from "node:assert/strict"
import { by, editor, headers, region, runTransformScenario, watchEdits } from "./fixtures/transform-editor.js"
import { proposals } from "./fixtures/transform-proposals.ts"

async function independentTrial(page, origin, datasourceId) {
    const base = { datasourceId, table: "records", operation: { id: "data.query", version: 2 } }
    const created = await page.request.post(origin + "/api/workspaces", {
        headers: { ...headers, origin }, data: {
            title: "独立显示", version: 3,
            queries: [
                { ...base, id: "rows", fields: ["id", "status", "name"], identity: "id", sql: "SELECT id, status, name FROM records" },
                { ...base, id: "counts", fields: ["status", "n"], sql: "SELECT status, COUNT(id) AS n FROM records GROUP BY status ORDER BY n DESC",
                    annotations: { dimensions: ["status"], measures: [{ fn: "count", field: "id", as: "n" }] } },
            ],
            components: [
                { id: "source", type: "chart", chartType: "bar", queryId: "counts", xField: "status", yField: "n",
                    title: "状态统计" },
                { id: "target", type: "table", queryId: "rows", title: "独立列表" },
                { id: "selected", type: "detail", queryId: "rows", title: "资料", rowFrom: { componentId: "target", keyField: "id" } },
            ],
        },
    })
    assert.equal(created.status(), 201, await created.text())
    const initial = await created.json()
    const edit = editor(page, origin + "/api/workspaces/" + initial.id, initial)
    await page.goto(origin + "/community?workspace=" + initial.id)
    await page.locator(".recharts-bar-rectangle path").first().click()
    const table = region(page, "独立列表")
    await by(table, "cell", "Gamma").waitFor()
    await by(table, "cell", "Beta").waitFor()
    await edit.open("独立列表", "name")
    const fields = edit.dialog.getByLabel("目标字段", { exact: true })
    assert.deepEqual(await fields.evaluate(el => Array.from(el.options, opt => opt.value)), ["id", "status", "name"])
    await edit.cancel()
    await edit.preview(proposals.independent)
    await edit.write(edit.activate)
    await by(table, "cell", "new-Alpha").waitFor()
    await by(table, "cell", "done-Beta").waitFor()
    await by(table, "cell", "done-Beta").click({ button: "right" })
    await by(page, "menuitem", "查看完整内容").waitFor()
    assert.equal(await by(page, "menuitem", "仅显示此值").count(), 0)
    assert.equal(await by(page, "menuitem", "排除此值").count(), 0)
    await by(page, "menuitem", "查看完整内容").click()
    const viewer = by(page, "dialog", "name")
    assert.equal(await viewer.locator("pre").textContent(), "done-Beta")
    await by(viewer, "button", "复制").click()
    await viewer.getByText("已复制单元格").waitFor()
    assert.equal(await page.evaluate(() => window.copies.at(-1)), "done-Beta")
    await page.keyboard.press("Escape")
    await viewer.waitFor({ state: "hidden" })
    await edit.unchanged()
}

async function dynamicQuery(page, origin, datasourceId) {
    // Only an exact direct projection can change sibling fields while retaining
    // the target's authorization. Adding an ORDER BY creates a new SQL binding.
    const projection = fields => "SELECT " + fields.map(name => '"' + name + '"').join(", ") + ' FROM "named_rows"'
    const initialFields = ["id", "name", "index"]
    const query = {
        id: "changing",
        datasourceId,
        table: "named_rows",
        fields: initialFields,
        operation: { id: "data.query", version: 2 },
        sql: projection(initialFields),
        identity: "id",
    }
    const titles = ["动态同一行", "动态当前结果"]
    const created = await page.request.post(origin + "/api/workspaces", {
        headers: { ...headers, origin }, data: {
            title: "动态查询列", version: 3, queries: [query],
            components: titles.map((title, i) => ({ id: "table" + i, type: "table", queryId: query.id, title })),
        },
    })
    assert.equal(created.status(), 201, await created.text())
    const initial = await created.json()
    const endpoint = origin + "/api/workspaces/" + initial.id
    const edit = editor(page, endpoint, initial)
    await page.goto(origin + "/community?workspace=" + initial.id)
    await edit.apply(proposals.dynamicRow)
    let current = await edit.apply(proposals.dynamicPage)
    const checkEdits = watchEdits(page)
    const verify = async (expected) => {
        for (const title of titles) await by(region(page, title), "cell", expected).waitFor()
        assert.equal(await edit.dialog.count(), 0)
    }
    // Once approved, both the input set and the order belong to the candidate.
    const approved = ["name", "id", "index"]
    for (const component of current.document.components) assert.deepEqual(component.transforms[0].fields, approved)
    await verify("Alpha-1-101")
    const updatedFields = [...initialFields, "状态 标签"]
    for (const [fields, sql, code] of [
        [updatedFields, query.sql, "workspace_invalid_params"],
        [updatedFields, projection(updatedFields) + " ORDER BY id ASC", "workspace_transform_binding"],
        [["id", "name"], projection(["id", "name"]), "invalid_input"],
    ]) {
        const { revision, document } = current
        const denied = await page.request.put(endpoint, {
            headers: { ...headers, origin },
            data: { revision, document: { ...document, queries: [{ ...document.queries[0], fields, sql }] } },
        })
        assert.equal(denied.status(), 400, await denied.text())
        assert.equal((await denied.json()).code, code)
        const stored = await (await page.request.get(endpoint, { headers })).json()
        assert.equal(stored.revision, revision)
        assert.deepEqual(stored.document, document)
    }
    for (const fields of [
        updatedFields,
        ["状态 标签", "index", "id", "name"],
        ["index", "id", "name"],
    ]) {
        const { document, revision } = current
        const sql = projection(fields)
        const response = await page.request.put(endpoint, {
            headers: { ...headers, origin },
            data: { revision, document: { ...document, queries: [{ ...document.queries[0], sql, fields }] } },
        })
        assert.equal(response.status(), 200, await response.text())
        current = await response.json()
        assert.equal(current.revision, revision + 1)
        assert.deepEqual(current.document.components, document.components)
        assert.equal(current.document.queries[0].sql, sql)
        assert.deepEqual(current.document.queries[0].fields, fields)
        const grants = titles.map((_, i) => page.waitForResponse((item) =>
            item.url().endsWith("/api/workspaces/transforms/run") && item.request().postDataJSON().componentId === "table" + i))
        const [responses] = await Promise.all([Promise.all(grants), page.reload()])
        await verify("Alpha-1-101")
        for (const grant of responses) {
            assert.equal(grant.status(), 200)
            assert.deepEqual((await grant.json()).fields, approved)
        }
        const stored = await page.request.get(endpoint, { headers })
        assert.equal((await stored.json()).revision, current.revision)
    }
    // The API client issued only the three query edits. Page-level requests track
    // any unintended browser writes, retrials or confirmations during reload.
    checkEdits([])
}

export default function transformBindings(page, origin) {
    return runTransformScenario(page, origin, checkBindings)
}

async function checkBindings(page, origin, source) {
    await independentTrial(page, origin, source.id)
    console.log("Independent table script trial and unchanged chart scope passed")
    await dynamicQuery(page, origin, source.id)
    console.log("Query edits preserved both approved projections and rejected missing inputs")
}
