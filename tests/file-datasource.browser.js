export default async function runScenario(page, origin) {
    const context = await page.context().browser().newContext({ viewport: { width: 1440, height: 900 } })
    context.setDefaultTimeout(12_000)
    const view = await context.newPage()
    const errors = []
    view.on("pageerror", (error) => errors.push(error.message))
    view.setDefaultTimeout(10000)
    const button = (name) => view.getByRole("button", { name, exact: true })
    const dialog = view.getByRole("dialog")
    const assert = (condition, message) => { if (!condition) throw new Error(message) }
    const sourceName = "销售文件验收"
    const sourceEntry = view.locator("li").filter({ hasText: sourceName }).getByRole("button", { name: "查看结构" })
    let stage = "login"
    async function checkRows(customerName, target = view) {
        const table = target.getByRole("table").filter({ has: target.getByRole("columnheader", { name: "客户名称" }) })
        await table.getByRole("cell", { name: customerName, exact: true }).waitFor()
        const rows = await table.locator("tbody tr").evaluateAll((items) =>
            items.map((row) => Array.from(row.querySelectorAll('td:not(:has([role="checkbox"]))'), (td) => td.textContent)),
        )
        assert(rows.length === 5, "Looking up customer names must preserve all five orders")
        const expected = { "SO-01": customerName, "SO-02": "一号", "SO-03": "—", "SO-04": "—", "SO-05": "—" }
        for (const [orderId, name] of Object.entries(expected)) {
            assert(rows.find(([id]) => id === orderId)?.[2] === name, `Incorrect lookup on ${orderId}: ${JSON.stringify(rows)}`)
        }
        assert(rows.reduce((total, row) => total + Number(row[1]), 0) === 50, "The five displayed amounts should total 50")
        const count = target.locator("section").filter({ has: target.getByRole("heading", { name: "订单总数" }) })
        await count.getByText("5", { exact: true }).waitFor()
    }
    async function openWorkspace(target = view, title = "文件订单工作台") {
        await target.getByRole("button", { name: "我的工作台", exact: true }).first().click()
        await target.locator("#main-content").getByRole("button", { name: title, exact: true }).click()
    }
    async function signIn(target) {
        await target.goto(`${origin}/`)
        await target.getByLabel("管理员账号").fill("admin")
        await target.getByLabel("密码", { exact: true }).fill("shuriva")
        await target.getByRole("button", { name: "登录", exact: true }).click()
    }
    async function openSource() {
        await button("数据源").first().click()
        await sourceEntry.click()
    }
    async function replaceCustomers(csv) {
        await button("添加或替换文件").click()
        await dialog.getByLabel("选择文件").setInputFiles({ name: "客户.csv", mimeType: "text/csv", buffer: Buffer.from(csv, "utf8") })
        await dialog.getByLabel("导入方式").selectOption("replace")
        await dialog.getByLabel("目标表名").selectOption("客户")
        await dialog.getByRole("button", { name: "确认导入" }).click()
    }

    try {
        await signIn(view)
        let schemaRequests = 0
        const countSchemas = request => {
            if (/\/api\/datasources\/[^/]+\/schema$/.test(new URL(request.url()).pathname)) schemaRequests++
        }
        view.on("request", countSchemas)
        await button("数据源").first().click()
        stage = "pick sheets and preview"
        assert(await button("导入本地文件").count() === 0, "File import must be available through the type selector")
        await button("添加数据源").click()
        const form = dialog.getByRole("form", { name: "添加数据源" })
        await form.getByLabel("类型").selectOption("file")
        assert(await form.getByLabel("混合导入 CSV 和 Excel").count() === 0, "Both formats should work without a checkbox")
        await form.getByLabel("选择文件").setInputFiles({ name: "日期样本.csv", mimeType: "text/csv",
            buffer: Buffer.from("日,时间,备注\n2026-05-01,2026-05-01T08:30:00Z,2026-04-31", "utf8") })
        const sample = form.getByRole("table", { name: "日期样本 数据预览" })
        await sample.getByText("日期", { exact: true }).waitFor()
        await sample.getByText("日期时间", { exact: true }).waitFor()
        await sample.getByRole("columnheader", { name: "备注", exact: true }).waitFor()
        await form.getByLabel("选择文件").setInputFiles([
            "tests/fixtures/file-datasource/订单.csv",
            "tests/fixtures/file-datasource/客户资料.xlsx",
        ])
        const sheet = form.getByRole("checkbox", { name: "导入 客户资料.xlsx · 客户", exact: true })
        await sheet.check()
        assert(!await form.getByRole("checkbox", { name: "导入 客户资料.xlsx · 导入说明" }).isChecked(), "Unselected sheets must be optional")
        await form.locator("section").filter({ hasText: "客户资料.xlsx · 客户" }).getByRole("button", { name: "预览数据" }).click()
        await form.getByRole("table", { name: "客户 数据预览" }).getByRole("cell", { name: "001", exact: true }).waitFor()
        await view.setViewportSize({ width: 390, height: 844 })
        const width = await form.evaluate((element) => {
            const rect = element.getBoundingClientRect()
            return { left: rect.left, right: rect.right, viewport: window.innerWidth }
        })
        assert(width.left >= -1 && width.right <= width.viewport + 1, "Preview form must fit the mobile viewport")
        await view.setViewportSize({ width: 1440, height: 900 })
        await form.getByLabel("数据源名称").fill(sourceName)
        await form.getByRole("button", { name: "确认导入" }).click()
        await dialog.waitFor({ state: "hidden" })
        await sourceEntry.waitFor()
        await view.locator("li").filter({ hasText: sourceName }).getByText(/已补全.*张表/).waitFor()
        assert(schemaRequests === 0, "Listing and importing sources must not request a schema before opening a source")
        view.off("request", countSchemas)
        await sourceEntry.click()
        await view.getByRole("heading", { name: sourceName }).waitFor()
        const navigation = view.locator("main aside")
        await navigation.getByRole("button", { name: /^订单/ }).click()
        assert(await navigation.getByRole("button", { name: /^导入说明/ }).count() === 0, "Unselected sheet must not appear in the source")
        assert(await view.getByRole("checkbox", { name: "允许读取当前结果中的全部表和字段", exact: true }).isChecked(), "Imported tables should be readable immediately")
        for (const name of [/^客户/, /^订单/]) {
            await navigation.getByRole("button", { name }).click()
            await view.getByRole("tab", { name: "权限与分析" }).click()
            assert(await view.getByLabel("当前结果全部读取").isChecked(), "Imported fields should be readable")
            assert(await view.getByLabel("当前结果全部AI 取值").isChecked(), "All fields classified as normal should allow value probes after analysis")
            assert(await button("AI 重新分析本表").isEnabled(), "AI should be able to reanalyze the imported fields")
        }
        stage = "confirm relation"
        await view.getByRole("tab", { name: "表关系" }).click()
        await button("添加关系").click()
        await view.getByLabel("目标表", { exact: true }).selectOption("客户")
        await view.getByLabel("第 1 组本表字段").selectOption("客户编号")
        await view.getByLabel("第 1 组目标表字段").selectOption("客户编码")
        await button("预览匹配").click()
        await view.getByText("来源共 5 行，已匹配 3 行，未匹配 1 行，关联字段为空 1 行。").waitFor()
        await button("确认添加关系").click()
        await button("保存更改").click()
        await view.getByText("已保存，刷新页面后仍会保留。").waitFor()
        stage = "generate from the file source"
        await button("我的工作台").first().click()
        await view.locator("#main-content").getByRole("button", { name: "创建工作台" }).first().click()
        await button("选择数据源").click()
        await view.getByLabel(`选择 ${sourceName}`).check()
        await button("确认选择").click()
        await view.getByRole("textbox", { name: "描述你想完成的业务任务" }).fill("生成文件订单工作台，显示每笔订单的金额和客户名称，并统计订单总数")
        await button("发送").click()
        await view.getByRole("heading", { name: "文件订单工作台" }).waitFor()
        await checkRows("青禾")
        const workspaceUrl = new URL("/api/workspaces", view.url()).href
        const [created] = await Promise.all([
            view.waitForResponse((res) => res.url() === workspaceUrl && res.request().method() === "POST"),
            button("保存工作台").click(),
        ])
        assert(created.status() === 201, "Could not save the file workspace")
        const saved = await created.json()
        const separateLookupTitle = "独立文件订单"
        const table = saved.document.components.find((item) => item.type === "table")
        const separateLookup = await view.request.post(workspaceUrl, {
            headers: { "x-shuriva-request": "1" },
            data: {
                ...saved.document,
                queries: saved.document.queries.filter(item => item.id === table.queryId),
                title: separateLookupTitle,
                components: [{ type: "table", id: table.id, title: table.title, queryId: table.queryId }],
            },
        })
        assert(separateLookup.status() === 201, "Could not prepare a saved independent lookup workspace")
        const separateLookupId = (await separateLookup.json()).id
        await view.reload()
        await openWorkspace()
        await checkRows("青禾")
        stage = "open saved data in another signed-in browser session"
        const secondSession = await page.context().browser().newContext()
        secondSession.setDefaultTimeout(12_000)
        try {
            const other = await secondSession.newPage()
            await signIn(other)
            await openWorkspace(other)
            await checkRows("青禾", other)
        } finally {
            await secondSession.close()
        }
        stage = "replace a file and refresh the saved workspace"
        await openSource()
        await replaceCustomers("客户编码,姓名\n001,青禾更新\n1,一号\n003,\n")
        await dialog.waitFor({ state: "hidden" })
        await openWorkspace()
        await checkRows("青禾更新")
        stage = "reject an ambiguous replacement"
        await openSource()
        await replaceCustomers("客户编码,姓名\n001,重复甲\n001,重复乙\n")
        await dialog.getByRole("alert").filter({ hasText: /重复/ }).waitFor()
        await dialog.getByRole("button", { name: "取消" }).click()
        await openWorkspace()
        await checkRows("青禾更新")
        await openWorkspace(view, separateLookupTitle)
        await view.getByRole("cell", { name: "青禾更新", exact: true }).waitFor()
        stage = "invalidate a removed relation"
        await openSource()
        await navigation.getByRole("button", { name: /^订单/ }).click()
        await view.getByRole("tab", { name: "表关系" }).click()
        await button("移除关系").click()
        await button("保存更改").click()
        await view.getByText("已保存，刷新页面后仍会保留。").waitFor()
        await openWorkspace()
        await view.getByRole("alert").first().waitFor()
        assert(await view.getByRole("cell", { name: "青禾更新" }).count() === 0, "A removed relationship must stop serving joined rows")
        const [response] = await Promise.all([
            view.waitForResponse((res) => res.url() === origin + "/api/workspaces/" + separateLookupId + "/query", { timeout: 10000 }),
            openWorkspace(view, separateLookupTitle),
        ])
        assert(response.status() === 400, "A saved independent lookup must recheck its relation")
        const failure = await response.json()
        assert(["sql_invalid", "file_relation_unavailable", "workspace_relation_unavailable"].includes(failure.code),
            "Removing the relationship should invalidate the join: " + JSON.stringify(failure))
        await view.getByRole("alert").first().waitFor()
        assert(await view.getByRole("cell", { name: "青禾更新", exact: true }).count() === 0, "A independent workspace must discard old joined rows")
        assert(errors.length === 0, `Unhandled browser errors: ${errors.join("; ")}`)
        return { csv: true, xlsxSheets: 2, importedTables: 2, orders: 5, amount: 50, matched: 3, emptyKeys: 1, orphanKeys: 1,
            savedReopened: true, separateSession: true, replacement: true, rollback: true, removedRelationRejected: true, separateLookupRelationRechecked: true, mobile: true, pageErrors: 0 }
    } catch (error) {
        throw new Error(`Failed at ${stage}. ${error.message}. Page: ${(await view.locator("body").innerText()).slice(-1600)}`)
    } finally {
        await context.close()
    }
}
