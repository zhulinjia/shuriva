export default async function runScenario(page, origin) {
    const context = await page
        .context()
        .browser()
        .newContext({ viewport: { width: 1440, height: 900 } })
    const testPage = await context.newPage()
    const errors = []
    testPage.on("pageerror", (error) => errors.push(error.message))
    const assert = (condition, message) => {
        if (!condition) throw new Error(message)
    }
    try {
        await testPage.goto(`${origin}/`)
        const info = await (await testPage.request.get(`${origin}/test-info`)).json()
        await testPage.getByLabel("管理员账号").fill("admin")
        await testPage.getByLabel("密码", { exact: true }).fill("shuriva")
        await testPage.getByRole("button", { name: "登录", exact: true }).click()
        await testPage.getByRole("button", { name: "数据源", exact: true }).click()
        const add = testPage.getByRole("button", { name: "添加数据源", exact: true })
        await add.waitFor()
        assert(!await testPage.getByRole("form", { name: "添加数据源" }).isVisible(), "Connected sources take priority")
        await add.click()
        await testPage.getByLabel("名称", { exact: true }).fill("结构验收示例库")
        await testPage.getByLabel("服务器上的数据库文件路径").fill(info.metadataPath)
        await testPage.getByRole("button", { name: "测试并添加" }).click()
        await testPage.getByText("连接已添加。", { exact: true }).waitFor()
        const source = testPage.locator("li").filter({ hasText: "结构验收示例库" })
        await source.getByRole("button", { name: "查看结构" }).click()
        const search = testPage.getByLabel("搜索表或视图")
        const orders = testPage.getByRole("heading", { name: "orders", exact: true })
        const edit = testPage.getByRole("button", { name: "编辑说明与范围" })
        const ask = testPage.getByRole("button", { name: "用此表提问" })
        await search.fill("orders")
        await orders.waitFor()
        await ask.waitFor()
        assert(!await testPage.getByLabel("表的业务说明").isVisible(), "Schema should open in read mode")
        await search.fill("no_matching_result")
        await testPage.getByText("没有匹配的表或视图。").waitFor()
        assert(!await orders.isVisible() && !await ask.isVisible(), "Do not retain the previous table in an empty search")
        await testPage.getByRole("button", { name: "清空搜索" }).click()
        await testPage
            .locator("main aside")
            .getByRole("button", { name: /^orders/ })
            .click()
        await testPage.getByText("数据库定义", { exact: true }).waitFor()
        assert(
            await testPage.getByText("tenant_id → tenant_id，customer_id → customer_id").isVisible(),
            "Composite foreign key must be visible",
        )
        await edit.click()
        const save = testPage.getByRole("button", { name: "保存说明与范围" })
        await testPage.getByLabel("表的业务说明").fill("临时表说明")
        await search.fill("customers")
        await testPage.getByText(/不在搜索结果中/).waitFor()
        assert(await orders.isVisible(), "An active edit must stay attached to its original table")
        await testPage.getByRole("button", { name: "返回当前表" }).click()
        await testPage.getByLabel("表的业务说明").clear()
        await testPage.getByLabel("字段 amount 的业务说明").fill("临时字段说明")
        await testPage.getByLabel("字段 amount 的业务说明").clear()
        assert(await save.isDisabled(), "Clearing previously blank notes should restore a clean form")
        await testPage.getByRole("radio", { name: "仅选择的表和字段" }).check()
        await testPage.getByRole("radio", { name: "全部读取到的表和字段（默认）" }).check()
        assert(await save.isDisabled(), "Restoring the original scope should clear the draft")
        await testPage.getByLabel("表的业务说明").fill("每条记录代表一笔订单")
        await testPage.getByLabel("字段 amount 的业务说明").fill("订单实付金额")
        await testPage.getByRole("radio", { name: "仅选择的表和字段" }).check()
        await testPage.getByLabel("允许 AI 使用字段 amount").uncheck()
        await testPage.getByRole("radio", { name: "全部读取到的表和字段（默认）" }).check()
        await testPage.getByRole("radio", { name: "仅选择的表和字段" }).check()
        assert(!(await testPage.getByLabel("允许 AI 使用字段 amount").isChecked()), "Switching scope must preserve the field selection")
        await testPage.getByRole("button", { name: "添加关系", exact: true }).click()
        await testPage.getByLabel("目标表", { exact: true }).selectOption("customers")
        await testPage.getByLabel("第 1 组本表字段").selectOption("customer_id")
        await testPage.getByLabel("第 1 组目标表字段").selectOption("customer_id")
        await testPage.getByLabel("关系说明（选填）").fill("订单对应客户")
        await testPage.getByRole("button", { name: "确认添加关系" }).click()
        assert(await testPage.getByText("用户确认", { exact: true }).isVisible(), "Confirmed relation must be visible")
        const hold = Promise.withResolvers()
        await testPage.route("**/api/datasources/*/metadata", async (route) => {
            await hold.promise
            await route.continue()
        }, { times: 1 })
        try {
            await save.click()
            await testPage.getByRole("button", { name: "正在保存…" }).waitFor()
            await testPage.getByRole("button", { name: "模型服务", exact: true }).first().click()
            assert(await testPage.getByRole("button", { name: "返回数据源" }).isDisabled(), "Keep metadata open during save")
            assert(await testPage.getByRole("dialog").count() === 0, "Saving must not trigger a discard prompt")
        } finally {
            hold.resolve()
        }
        await testPage.getByText("已保存，刷新页面后仍会保留。").waitFor()
        await testPage.reload()
        await testPage.getByRole("button", { name: "数据源", exact: true }).click()
        await testPage.locator("li").filter({ hasText: "结构验收示例库" }).getByRole("button", { name: "查看结构" }).click()
        await testPage
            .locator("main aside")
            .getByRole("button", { name: /^orders/ })
            .click()
        await edit.click()
        assert((await testPage.getByLabel("表的业务说明").inputValue()) === "每条记录代表一笔订单", "Table note must persist")
        assert((await testPage.getByLabel("字段 amount 的业务说明").inputValue()) === "订单实付金额", "Field note must persist")
        const note = testPage.getByLabel("表的业务说明")
        await note.fill("冲突后准备放弃的说明")
        await testPage.route("**/api/datasources/*/metadata", (route) => route.fulfill({
            status: 409, json: { error: "配置已更新" },
        }), { times: 1 })
        await save.click()
        const resume = Promise.withResolvers()
        await testPage.route("**/api/datasources/*/schema", async (route) => {
            await resume.promise
            await route.continue()
        }, { times: 1 })
        try {
            await testPage.getByRole("button", { name: "放弃本地修改并读取最新" }).click()
            await testPage.getByRole("button", { name: "正在读取…" }).waitFor()
            assert(await note.isDisabled() && await save.isDisabled(), "Conflict reload must lock both editing and saving")
        } finally {
            resume.resolve()
        }
        await testPage.getByText("有未保存的修改", { exact: true }).waitFor({ state: "hidden" })
        assert(await note.inputValue() === "每条记录代表一笔订单", "Conflict reload should restore the saved note")
        await testPage.route("**/api/datasources/*/schema", async (route) => {
            const response = await route.fetch()
            const schema = await response.json()
            const orders = schema.tables.find((table) => table.name === "orders")
            orders.columns = orders.columns.filter((column) => column.name !== "amount")
            await route.fulfill({ response, json: schema })
        }, { times: 1 })
        const refresh = testPage.getByRole("button", { name: "刷新结构" })
        const staleNote = testPage.getByText(/部分已保存的说明对应的表或字段暂不可见/)
        await refresh.click()
        await staleNote.waitFor()
        await refresh.click()
        await staleNote.waitFor({ state: "hidden" })
        assert((await testPage.getByLabel("字段 amount 的业务说明").inputValue()) === "订单实付金额", "Restoring a column must retain its note")
        assert(!(await testPage.getByLabel("允许 AI 使用字段 amount").isChecked()), "Selected scope must persist")
        assert(await testPage.getByText("订单对应客户", { exact: true }).isVisible(), "Confirmed relation must persist")
        await testPage.getByLabel("允许 AI 使用字段 tenant_id").uncheck()
        await testPage.getByLabel("允许 AI 使用字段 tenant_id").check()
        assert(await save.isDisabled(), "Reselecting a field must not count the selection order as an edit")
        await testPage.getByLabel("表的业务说明").fill("尚未保存的输入")
        await testPage.getByRole("button", { name: "返回数据源" }).click()
        assert(await testPage.getByText(/有未保存的说明/).isVisible(), "Returning to the list must retain drafts")
        await testPage.locator("li").filter({ hasText: "结构验收示例库" }).getByRole("button", { name: "查看结构" }).click()
        await testPage
            .locator("main aside")
            .getByRole("button", { name: /^orders/ })
            .click()
        assert((await testPage.getByLabel("表的业务说明").inputValue()) === "尚未保存的输入", "Draft must survive switching views")
        await testPage.getByRole("button", { name: "保存说明与范围" }).click()
        await testPage.getByText("已保存，刷新页面后仍会保留。").waitFor()
        await testPage.setViewportSize({ width: 390, height: 844 })
        const width = await testPage.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: innerWidth }))
        assert(width.content <= width.viewport + 1, `Unexpected horizontal page overflow: ${JSON.stringify(width)}`)
        await testPage.getByRole("button", { name: "预览结构" }).click()
        await testPage.getByRole("button", { name: "返回表和视图" }).click()
        await search.fill("wide_fields")
        await testPage.getByRole("button", { name: /^wide_fields/ }).click()
        await testPage.getByRole("heading", { name: "wide_fields", exact: true }).waitFor()
        await ask.click()
        await testPage.getByRole("button", { name: /已选择 1 个数据源，结构验收示例库/ }).waitFor()
        const question = testPage.getByRole("textbox", { name: "描述你想完成的业务任务" })
        await testPage.getByText("目标表 · wide_fields", { exact: true }).waitFor()
        assert(await question.evaluate((field) => field === document.activeElement))
        assert((await question.inputValue()) === "", "The table must not overwrite the question")
        const turns = []
        testPage.on("request", (request) => {
            if (request.url() === origin + "/api/assistant/turns") turns.push(request.postDataJSON())
        })
        const send = testPage.getByRole("button", { name: "发送", exact: true })
        await question.fill("查看选定表的字段")
        await send.click()
        await testPage.getByRole("cell", { name: "field_39", exact: true }).waitFor()
        assert(turns[0].tableTarget?.tableName === "wide_fields", "The first turn must bind the selected table")
        await question.fill("再看下一页")
        await send.click()
        await testPage.getByRole("cell", { name: "field_40", exact: true }).waitFor()
        assert(turns[1].continuation?.pageRef && !turns[1].tableTarget, "Use the signed page target only once")
        await question.fill("确认当前表")
        await send.click()
        await testPage.getByRole("button", { name: /结构验收示例库 · wide_fields/ }).click()
        await question.fill("查看选定表的字段")
        await testPage.getByText("目标表 · wide_fields", { exact: true }).waitFor()
        await send.click()
        await testPage.getByRole("cell", { name: "field_39", exact: true }).waitFor()
        assert(turns[3].tableTarget?.tableName === "wide_fields" && turns[3].continuation?.choicesRef
            && !turns[3].continuation?.objectRef, "Editing a suggestion must retain the original scope and clear the temporary choice")
        assert(errors.length === 0, `Browser errors: ${errors.join("; ")}`)
        return {
            realSqlite: true,
            compositeForeignKey: true,
            notesPersist: true,
            confirmedRelation: true,
            aiScope: true,
            draftPreserved: true,
            mobile: true,
            browserErrors: errors.length,
        }
    } finally {
        await context.close()
    }
}
