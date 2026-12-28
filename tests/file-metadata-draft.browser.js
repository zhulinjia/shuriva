import assert from "node:assert/strict"

export default async function fileMetadataDraft(page, origin) {
    page.setDefaultTimeout(16000)
    const headers = { origin, "x-shuriva-request": "1" }
    const post = (path, data) => page.request.post(origin + "/api/" + path, { headers, data })
    const input = mode => ({
        files: [{ name: "orders.csv", content: Buffer.from("status,price\n" + mode + ",1").toString("base64") }],
        tables: [{ fileIndex: 0, sheet: "orders", table: "orders", mode }],
    })
    assert.ok((await post("auth/login", { username: "admin", password: "shuriva" })).ok())
    const name = "文件说明草稿"
    const created = await post("file-import", { name, ...input("add") })
    assert.equal(created.status(), 201)
    const url = "datasources/" + (await created.json()).id
    await page.goto(origin + "/community")
    const button = name => page.getByRole("button", { name, exact: true })
    const open = () => page.locator("li").filter({ hasText: name }).getByRole("button", { name: "查看结构" }).click()
    await button("数据源").click()
    await open()
    await button("编辑说明").click()
    const note = page.getByLabel("字段 status 的业务说明", { exact: true })
    await note.fill("仅适用于原文件")
    assert.ok((await post(url + "/file-import", { revision: 1, ...input("replace") })).ok())
    const changed = page.waitForResponse(r => r.url().endsWith(url + "/schema"))
    await button("刷新结构").click()
    assert.equal((await (await changed).json()).fileRevision, 2)
    await button("返回数据源").click()
    await open()
    const save = page.waitForResponse(r => r.url().endsWith(url + "/metadata"))
    await button("保存更改").click()
    const response = await save
    assert.equal(response.request().postDataJSON().expectedFileRevision, 1)
    assert.equal(response.status(), 409)
    await page.getByRole("alert").filter({ hasText: "当前输入仍保留" }).waitFor()
    assert.equal(await note.inputValue(), "仅适用于原文件")
    await button("放弃本地修改并读取最新").click()
    await page.getByText("有未保存的修改", { exact: true }).waitFor({ state: "hidden" })
    const latest = await (await page.request.get(origin + "/api/" + url + "/schema")).json()
    assert.deepEqual(latest.preferences.tables, [])
}
