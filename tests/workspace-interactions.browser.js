import { openWorkspaceCreation } from "./fixtures/workspace-navigation.js"

export default async function runScenario(page, origin) {
    const title = "可交互记录工作台"
    const context = await page.context().browser().newContext({ viewport: { width: 1440, height: 900 } })
    context.setDefaultTimeout(12_000)
    const testPage = await context.newPage()
    const errors = []
    let generationRequests = 0
    const assert = (condition, message) => {
        if (!condition) throw new Error(message)
    }
    const button = (name) => testPage.getByRole("button", { name, exact: true })
    const main = testPage.locator("#main-content")

    testPage.setDefaultTimeout(10_000)
    testPage.on("pageerror", (error) => errors.push(error.message))
    testPage.on("request", (request) => {
        if (request.method() === "POST" && request.url() === `${origin}/api/assistant/turns`) generationRequests++
    })

    async function postFromUi(path, action) {
        const [response] = await Promise.all([
            testPage.waitForResponse((item) => item.request().method() === "POST" && item.url() === `${origin}${path}`
                && item.request().headers()["x-shuriva-page-info"] !== "total"),
            action(),
        ])
        assert(response.ok(), `${path} returned HTTP ${response.status()}`)
        return response
    }

    async function assertRows(...names) {
        if (names.length === 0) {
            await main.getByText("没有符合条件的数据。", { exact: true }).waitFor()
            return
        }
        const table = main.getByRole("table")
        for (const name of names) await table.getByRole("cell", { name, exact: true }).waitFor()
        assert((await table.getByRole("row").count()) === names.length + 1, `Expected table rows ${names.join(", ")}`)
    }

    async function filterRows(path, ...names) {
        const response = await postFromUi(path, () => button("应用筛选").click())
        const actual = (await response.json()).rows.map((row) => row.name)
        assert(
            actual.length === names.length && names.every((name) => actual.includes(name)),
            `Expected filtered rows ${JSON.stringify(names)}, received ${JSON.stringify(actual)}`,
        )
        await assertRows(...names)
        return response
    }

    async function openDetail(path, key, name, status) {
        const response = await postFromUi(path, () => button(`查看详情：${key}`).click())
        const dialog = testPage.getByRole("dialog", { name: "记录详情", exact: true })
        await dialog.getByText(name, { exact: true }).waitFor()
        await dialog.getByText(status, { exact: true }).waitFor()
        const { params } = response.request().postDataJSON()
        assert(String(params?.rowKey) === String(key), `Expected detail query for row ${key}`)
        if (key === 3) {
            const previous = await postFromUi(path, () => button("上一条").click())
            assert(previous.request().postDataJSON().params.rowKey === 1, "Previous row should follow filtered order")
            await dialog.getByText("Alpha", { exact: true }).waitFor()
            assert(await button("上一条").isDisabled(), "Cannot go before first page record")
            await postFromUi(path, () => button("下一条").click())
            await dialog.getByText(name, { exact: true }).waitFor()
            assert(await button("下一条").isDisabled(), "Cannot go past last page record")
        }
        await dialog.getByRole("button", { name: "关闭详情", exact: true }).click()
        await dialog.waitFor({ state: "hidden" })
    }

    try {
        const fixtureResponse = await testPage.request.get(`${origin}/test-info`)
        assert(fixtureResponse.ok(), "Start the isolated browser fixture on port 4618")
        const fixture = await fixtureResponse.json()
        assert(new URL(fixture.provider).origin.startsWith("http://127.0.0.1:"), "Expected a loopback model stub")
        assert(fixture.generationRequests === 0, "Start the current fixture in a fresh process")

        await testPage.goto(origin)
        await testPage.getByLabel("管理员账号").fill("admin")
        await testPage.getByLabel("密码", { exact: true }).fill("shuriva")
        await button("登录").click()
        await main.getByRole("region", { name: "首次创建工作台" }).getByRole("heading", { name: "从一个问题开始" }).waitFor()
        const settingsResponse = await testPage.request.get(`${origin}/api/settings/ai/providers`)
        assert(settingsResponse.ok(), "Could not confirm fixture model configuration")
        const { activeServiceId, providers } = await settingsResponse.json()
        const settings = providers.find((profile) => profile.serviceId === activeServiceId)
        assert(settings.baseUrl === fixture.provider && settings.defaultModel === "test-model", "Use a fresh fixture with the local model stub")

        await main.getByRole("button", { name: "创建工作台", exact: true }).first().click()
        await testPage.getByRole("textbox", { name: "描述你想完成的业务任务" }).fill("按名称和状态筛选记录，并查看所选行的详情")
        await button("选择数据源").click()
        await testPage.getByLabel("选择 验收测试库").check()
        await button("确认选择").click()
        const generation = await postFromUi("/api/assistant/turns", () => button("发送").click())
        const generated = (await generation.json()).blocks.find((block) => block.kind === "draft").document
        assert(generated?.version === 2 && generated.title === title, "The fixture must generate the v2 workspace")
        await main.getByRole("heading", { name: title, exact: true }).waitFor()
        await assertRows("Alpha", "Beta")

        const nameFilter = main.getByLabel("名称", { exact: true })
        const statusFilter = main.getByLabel("状态", { exact: true })
        const previewPath = "/api/workspaces/preview"
        await nameFilter.fill("lph")
        const preview = await filterRows(previewPath, "Alpha")
        assert(preview.request().postDataJSON()?.document?.version === 2, "Expected a v2 draft query")

        await statusFilter.fill("done")
        await filterRows(previewPath)

        await nameFilter.fill("")
        await statusFilter.fill("on")
        await filterRows(previewPath)

        await statusFilter.fill("done")
        await filterRows(previewPath, "Beta")
        await openDetail(previewPath, 2, "Beta", "done")
        await assertRows("Beta")
        await button("清空条件").click()
        await assertRows("Alpha", "Beta")
        await statusFilter.fill("done")
        await filterRows(previewPath, "Beta")

        const saved = await postFromUi("/api/workspaces", () => button("保存工作台").click())
        const workspace = await saved.json()
        assert(workspace.document?.version === 2, "The saved workspace must retain v2 bindings")
        await testPage.waitForURL(origin + "/community?workspace=" + workspace.id)
        const workspaceTitle = (name) => main.getByRole("heading", { name, exact: true, level: 1 })
        await workspaceTitle(title).waitFor()
        assert(await testPage.getByRole("banner").count() === 0, "The workspace does not need a second title bar")
        await button("收起 AI").waitFor()
        assert(await statusFilter.inputValue() === "done", "Saving should retain the current filter")
        await assertRows("Beta")
        await openWorkspaceCreation(testPage)
        const newPrompt = main.getByRole("textbox", { name: "描述你想完成的业务任务" })
        await newPrompt.waitFor()
        assert(await newPrompt.inputValue() === "", "Create should open a fresh workspace")
        await testPage.reload()
        await newPrompt.waitFor()
        await testPage.getByRole("list", { name: "主导航" }).getByRole("button", { name: "我的工作台", exact: true }).click()
        const entry = main.getByRole("list", { name: "工作台列表" }).getByRole("button", { name: title, exact: true })
        await entry.waitFor()
        const savedQueryPath = `/api/workspaces/${encodeURIComponent(workspace.id)}/query`
        const reopened = await postFromUi(savedQueryPath, () => entry.click())
        assert(reopened.request().postDataJSON()?.revision === workspace.revision, "Expected the saved workspace revision")
        await assertRows("Alpha", "Beta")

        await statusFilter.fill("new")
        await filterRows(savedQueryPath, "Alpha", "Gamma")
        await openDetail(savedQueryPath, 3, "Gamma", "new")
        await assertRows("Alpha", "Gamma")
        const usageResponse = await testPage.request.get(`${origin}/test-info`)
        assert(usageResponse.ok(), "Could not read fixture model usage")
        const modelRequests = (await usageResponse.json()).generationRequests
        assert(generationRequests === 1, `Expected one generation request, received ${generationRequests}`)
        assert(modelRequests === 2, `Expected two model requests for creation, received ${modelRequests}`)
        const dailyGenerationRequests = generationRequests - 1

        await button("展开 AI").click()
        const modifiedTitle = "已修改的记录"
        const workspaceUrl = `${origin}/api/workspaces/${encodeURIComponent(workspace.id)}`
        // A second device commits between generation and the editor's automatic PUT.
        const remoteTitle = "其他设备保存的标题"
        await testPage.route(workspaceUrl, async (route) => {
            assert(route.request().method() === "PUT", "Expected a workspace edit")
            assert(route.request().postDataJSON().revision === workspace.revision, "Unexpected autosave revision")
            const remote = await testPage.request.put(workspaceUrl, {
                headers: { "x-shuriva-request": "1" },
                data: { revision: workspace.revision, document: { ...workspace.document, title: remoteTitle } },
            })
            assert(remote.ok(), "Could not prepare the competing revision")
            await route.continue()
        }, { times: 1 })
        await main.getByLabel("描述工作台需求").fill("修改工作台标题")
        await postFromUi("/api/assistant/turns", () => button("发送").click())
        await main.getByRole("heading", { name: modifiedTitle, exact: true }).waitFor()
        await main.getByText(`工作台标题从「${title}」改为「${modifiedTitle}」`, { exact: true }).waitFor({ state: "attached" })

        await button("读取当前版本").click()
        await main.getByText(`工作台标题从「${remoteTitle}」改为「${modifiedTitle}」`, { exact: true }).waitFor({ state: "attached" })
        await main.getByRole("heading", { name: modifiedTitle, exact: true }).waitFor()
        await button("保存修改").click()
        await testPage.getByRole("dialog").getByRole("button", { name: "继续检查草稿" }).click()
        await button("放弃修改").click()
        await main.getByRole("heading", { name: remoteTitle, exact: true }).waitFor()
        await main.getByLabel("描述工作台需求").fill("修改工作台标题")
        await postFromUi("/api/assistant/turns", () => button("发送").click())
        await main.getByText("已自动保存", { exact: true }).waitFor()
        await workspaceTitle(modifiedTitle).waitFor()
        await button("保存修改").waitFor({ state: "hidden" })
        const persisted = await (await testPage.request.get(workspaceUrl)).json()
        assert(persisted.revision === workspace.revision + 2 && persisted.document.title === modifiedTitle, "Wrong saved revision or title")
        const finalUsage = await (await testPage.request.get(`${origin}/test-info`)).json()
        assert(generationRequests === 3 && finalUsage.generationRequests === 8,
            `Expected creation plus plan, describe, propose per edit. Received ${generationRequests} turns and ${finalUsage.generationRequests} calls`)
        assert(errors.length === 0, `Browser errors: ${errors.join("; ")}`)
        return {
            version: 2,
            draftFilters: true,
            draftDetail: true,
            savedAndReopened: true,
            savedFilters: true,
            savedDetail: true,
            createAfterSave: true,
            savePreservedFilter: true,
            conflictRefreshAndDiscard: true,
            savedTitleInNavigation: true,
            dailyGenerationRequests,
            generationRequests,
            modelRequests: finalUsage.generationRequests,
        }
    } finally {
        await context.close()
    }
}
