import assert from "node:assert/strict"

export default async function sourceTypes(page, origin) {
    page.setDefaultTimeout(12_000)
    const loggedIn = await page.request.post(origin + "/api/auth/login", {
        headers: { origin, "x-shuriva-request": "1" },
        data: { username: "admin", password: "shuriva" },
    })
    assert.ok(loggedIn.ok())
    const uploads = []
    page.on("request", (request) => {
        if (request.url().startsWith(origin + "/api/file-import")) uploads.push(new URL(request.url()).pathname)
    })
    await page.goto(origin + "/community?workspace=new")
    const prompt = page.getByRole("textbox", { name: "描述你想完成的业务任务" })
    await prompt.fill("查看本月订单")
    await page.getByRole("button", { name: "选择数据源", exact: true }).click()
    const picker = page.getByRole("dialog", { name: "选择工作台数据源" })
    const add = picker.getByRole("button", { name: "添加数据源" })
    const form = page.getByRole("dialog", { name: "添加数据源" })
    const type = form.getByRole("combobox", { name: "类型", exact: true })
    const file = form.getByLabel("选择文件")
    const name = form.getByLabel("数据源名称")
    const submit = form.getByRole("button", { name: "确认导入" })
    const csv = "tests/fixtures/file-datasource/订单.csv"
    const excel = "tests/fixtures/file-datasource/客户资料.xlsx"
    await picker.getByLabel("选择 验收测试库").check()
    await add.click()
    await type.selectOption("file")
    assert.equal(await file.getAttribute("accept"), ".csv,.xlsx")
    await file.setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("unrecognized") })
    await form.getByText("请选择 .csv 或 .xlsx 文件。").waitFor()
    assert.deepEqual(uploads, [])
    await file.setInputFiles(csv)
    await form.getByRole("table", { name: "订单 数据预览" }).waitFor()
    assert.equal(await name.inputValue(), "订单")
    await type.selectOption("sqlite")
    await type.selectOption("file")
    assert.equal(await file.inputValue(), "")
    assert.equal(await name.inputValue(), "")
    assert.equal(await form.getByRole("table").count(), 0)
    await page.setViewportSize({ width: 375, height: 667 })
    await file.setInputFiles(excel)
    const sheet = form.getByRole("checkbox", { name: "导入 客户资料.xlsx · 客户", exact: true })
    assert.equal(await sheet.isChecked(), false)
    await submit.click()
    await form.getByText("请至少勾选一张要导入的表。").waitFor()
    await sheet.check()
    assert.equal(await name.inputValue(), "客户资料")
    await name.fill("")
    await name.blur()
    assert.equal(await name.inputValue(), "客户资料")
    assert.deepEqual(uploads, ["/api/file-import/preview", "/api/file-import/preview"])
    await form.screenshot({ path: ".playwright-cli/create-source-excel.png", animations: "disabled" })
    const hold = Promise.withResolvers()
    await page.route(
        origin + "/api/file-import",
        async (route) => {
            await hold.promise
            await route.continue()
        },
        { times: 1 },
    )
    try {
        await submit.click()
        await form.getByText("正在导入…").waitFor()
        await page.keyboard.press("Escape")
        assert.ok(await type.isDisabled())
    } finally {
        hold.resolve()
    }
    const customers = picker.getByLabel("选择 客户资料")
    assert.equal(await customers.isChecked(), false)
    await customers.check()
    await add.click()
    await type.selectOption("mysql")
    await form.getByLabel("名称", { exact: true }).fill("未完成的连接")
    await form.getByLabel("端口").fill("3311")
    await type.selectOption("file")
    await file.setInputFiles(csv)
    assert.ok(await form.getByLabel("导入 订单.csv").isChecked())
    await submit.click()
    await form.getByText("文件已导入，可继续填写数据库连接。").waitFor()
    assert.equal(await type.inputValue(), "mysql")
    assert.equal(await form.getByLabel("名称", { exact: true }).inputValue(), "未完成的连接")
    assert.equal(await form.getByLabel("端口").inputValue(), "3311")
    await form.getByRole("button", { name: "返回选择数据源" }).click()
    const orders = picker.getByLabel("选择 订单", { exact: true })
    assert.equal(await orders.isChecked(), false)
    assert.ok(await customers.isChecked())
    assert.ok(await picker.getByLabel("选择 验收测试库").isChecked())
    await orders.check()
    await picker.getByRole("button", { name: "确认选择" }).click()
    await page.getByRole("button", { name: /已选择 3 个数据源/ }).waitFor()
    assert.equal(await prompt.inputValue(), "查看本月订单")
    assert.equal(uploads.filter((path) => path === "/api/file-import").length, 2)
}
