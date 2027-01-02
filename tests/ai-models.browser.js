import { openWorkspaceCreation } from "./fixtures/workspace-navigation.js"

export default async function aiModelsRegression(page, origin) {
    const context = await page
        .context()
        .browser()
        .newContext({ viewport: { width: 1440, height: 1000 } })
    const view = await context.newPage()
    const headers = { "x-shuriva-request": "1", origin }
    const assert = (condition, message) => {
        if (!condition) throw new Error(message)
    }
    const assertFeedbackAtButton = async (button) => {
        const feedbackId = await button.getAttribute("aria-describedby")
        assert(feedbackId, "The action must be associated with its local feedback")
        await view.waitForFunction(
            (id) => {
                const rect = document.getElementById(id)?.getBoundingClientRect()
                return rect && rect.top >= 0 && rect.bottom <= innerHeight + 1
            },
            feedbackId,
            { timeout: 3000 },
        )
        const placement = await button.evaluate((element, id) => {
            const action = element.getBoundingClientRect()
            const feedback = document.getElementById(id).getBoundingClientRect()
            return { gap: feedback.top - action.bottom, overlaps: feedback.left < action.right && feedback.right > action.left }
        }, feedbackId)
        assert(placement.gap >= 0 && placement.gap <= 32 && placement.overlaps, "Feedback must sit directly below the clicked button")
        assert((await view.locator("[data-sonner-toast]").count()) === 0, "Connection tests must not create a detached global notification")
    }
    const errors = []
    view.on("pageerror", (error) => errors.push(error.message))
    let original
    let activeProvider
    let workspaceId
    try {
        await view.goto(origin)
        await view.getByLabel("管理员账号").fill("admin")
        await view.getByLabel("密码", { exact: true }).fill("shuriva")
        await view.getByRole("button", { name: "登录", exact: true }).click()
        await view.getByRole("heading", { name: "我的工作台", exact: true }).waitFor()
        const snapshot = await (await view.request.get(origin + "/api/settings/ai/providers")).json()
        activeProvider = snapshot.providers.find((item) => item.serviceId === snapshot.activeServiceId)
        original = snapshot.providers.find((profile) => profile.provider === "custom")
        await view.getByRole("button", { name: "模型服务", exact: true }).first().click()
        const custom = () => view.getByRole("button", { name: "编辑 自定义（OpenAI 兼容） 配置", exact: true }).click()
        await custom()
        const ids = view.getByLabel("API 模型 ID", { exact: true })
        const labels = view.getByLabel("显示名称", { exact: true })
        await ids.first().waitFor()
        const key = view.getByLabel("API 密钥", { exact: true })
        await view.getByText("密钥已保存", { exact: true }).waitFor()
        assert((await key.inputValue()) === "", "Saved credentials must never be returned to the input")
        assert((await key.getAttribute("placeholder")).includes("已保存"), "A saved credential must look saved")
        await key.fill("test-only-key")
        await view.getByText("新密钥待保存", { exact: true }).waitFor()
        await view.getByRole("button", { name: "保存配置", exact: true }).click()
        await view.getByText("配置已保存。", { exact: true }).waitFor()
        await view.getByText("密钥已保存", { exact: true }).waitFor()
        await view.reload()
        await view.getByRole("heading", { name: "AI 设置", exact: true }).waitFor()
        await view.getByRole("button", { name: "编辑 自定义（OpenAI 兼容） 配置", exact: true }).waitFor()
        await view.getByRole("button", { name: "我的工作台", exact: true }).first().click()
        await view.getByRole("heading", { name: "我的工作台", exact: true }).waitFor()
        await view.clock.setFixedTime(new Date(Date.now() + 90_000))
        const directory = origin + "/api/settings/ai/providers"
        const readActive = async () => {
            const state = await (await view.request.get(directory)).json()
            return state.providers.find((item) => item.serviceId === state.activeServiceId)
        }
        const stale = await (await view.request.get(directory)).json()
        const release = Promise.withResolvers()
        await view.route(directory, async (route) => {
            await release.promise
            await route.fulfill({ json: stale })
        }, { times: 1 })
        const started = view.waitForRequest(directory)
        await view.getByRole("button", { name: "模型服务", exact: true }).first().click()
        await started
        await custom()
        await view.getByText("密钥已保存", { exact: true }).waitFor()
        assert((await key.inputValue()) === "", "Refreshing must show saved state without exposing a key")
        const baselineLabel = await labels.first().inputValue()
        await view.getByRole("button", { name: "测试连接", exact: true }).click()
        await view.getByText("连接成功", { exact: true }).waitFor()
        await labels.first().fill("本地未保存的名称")
        await view.getByRole("button", { name: "我的工作台", exact: true }).first().click()
        await view.getByRole("dialog").getByRole("button", { name: "继续编辑", exact: true }).click()
        assert((await labels.first().inputValue()) === "本地未保存的名称", "Cancelling navigation must preserve the draft")

        const { serviceId, serviceName, baseUrl, defaultModel, models, revision } = stale.providers.find((profile) => profile.provider === "custom")
        const externalSave = await view.request.put(origin + "/api/settings/ai/providers", {
            headers,
            data: { provider: "custom", serviceId, serviceName, baseUrl, defaultModel, models, revision },
        })
        assert(externalSave.ok(), "The second settings client must save its revision")
        const conflict = view.waitForResponse((response) => response.request().method() === "PUT" && response.url().endsWith("/api/settings/ai/providers"))
        await view.getByRole("button", { name: "保存配置", exact: true }).click()
        assert((await conflict).status() === 409, "A stale settings client must receive a version conflict")
        assert((await labels.first().inputValue()) === "本地未保存的名称", "Version conflicts must preserve the local draft")
        await view.evaluate((url) => {
            const fetch = window.fetch.bind(window)
            const pause = Promise.withResolvers()
            window.resumeReload = pause.resolve
            window.fetch = async (input, options) => {
                if (new URL(input, location.href).href === url) {
                    window.fetch = fetch
                    await pause.promise
                }
                return fetch(input, options)
            }
        }, directory)
        try {
            const refreshed = view.waitForResponse(directory, { timeout: 6000 })
            await view.getByRole("button", { name: "放弃当前服务草稿并读取最新配置", exact: true }).click()
            await view.getByText("正在读取最新配置…", { exact: true }).waitFor()
            assert(await labels.first().isDisabled(), "Do not accept input that an in-flight reload would replace")
            assert(await view.getByRole("button", { name: "保存配置", exact: true }).isDisabled(), "Do not race a save with a conflict reload")
            await view.evaluate(() => window.resumeReload())
            await refreshed
        } finally {
            await view.evaluate(() => window.resumeReload())
            release.resolve()
        }
        await view.waitForFunction((expected) => document.querySelector('input[name="models.0.label"]')?.value === expected, baselineLabel)
        assert((await view.getByText("连接成功", { exact: true }).count()) === 0, "Reloading a newer service revision must discard stale test results")
        await view.getByRole("button", { name: "添加模型", exact: true }).click()
        await labels.nth(1).fill("备用本地模型")
        await ids.nth(1).fill(" test-alt-model ")
        const alternate = view.getByRole("group", { name: "模型 备用本地模型", exact: true })
        let testCalls = 0
        await view.route("**/api/settings/ai/test", async (route) => {
            testCalls += 1
            await new Promise((resolve) => setTimeout(resolve, 700))
            await route.continue()
        })
        const testButton = alternate.getByRole("button", { name: "测试模型 test-alt-model", exact: true })
        await view.setViewportSize({ width: 1440, height: 800 })
        await testButton.scrollIntoViewIfNeeded()
        await testButton.evaluate((element) => {
            const rect = element.getBoundingClientRect()
            window.scrollBy(0, rect.bottom - innerHeight + 4)
        })
        await testButton.click()
        await alternate.getByText("正在测试连接…", { exact: true }).waitFor()
        assert(
            await alternate.getByRole("button", { name: "测试模型 test-alt-model", exact: true }).isDisabled(),
            "A running test must block repeat clicks",
        )
        await assertFeedbackAtButton(testButton)
        await alternate.getByText("连接成功", { exact: true }).waitFor()
        assert(testCalls === 1, "The connection test must make exactly one request")
        assert(
            await alternate.getByRole("button", { name: "重新测试模型 test-alt-model", exact: true }).isEnabled(),
            "Successful tests must offer a clear retest action",
        )
        await assertFeedbackAtButton(alternate.getByRole("button", { name: "重新测试模型 test-alt-model", exact: true }))
        assert(
            await alternate.getByText("连接成功", { exact: true }).isVisible(),
            "The result must remain beside the action after completion",
        )
        await view.unroute("**/api/settings/ai/test")
        await key.fill("wrong-test-key")
        assert((await alternate.getByText("连接成功", { exact: true }).count()) === 0, "Editing a credential must clear stale success")
        await alternate.getByRole("button", { name: "测试模型 test-alt-model", exact: true }).click()
        await alternate.getByText("连接测试失败", { exact: true }).waitFor()
        await assertFeedbackAtButton(alternate.getByRole("button", { name: "重新测试模型 test-alt-model", exact: true }))
        await alternate.getByText("模型服务拒绝了 API 密钥，请检查密钥是否正确或已过期。", { exact: true }).waitFor()
        assert((await key.inputValue()) === "wrong-test-key", "A failed test must keep the unsaved credential")
        await key.fill("test-only-key")
        await alternate.getByRole("button", { name: "测试模型 test-alt-model", exact: true }).click()
        await alternate.getByText("连接成功", { exact: true }).waitFor()
        await view.setViewportSize({ width: 1440, height: 1000 })
        await view.screenshot({ path: ".playwright-cli/ai-test-feedback-desktop.png", fullPage: true })
        await view.getByRole("button", { name: "保存配置", exact: true }).click()
        await view.getByText("配置已保存。", { exact: true }).waitFor()
        assert(
            await alternate.getByText("连接成功", { exact: true }).isVisible(),
            "Local test results must survive saving the configuration",
        )
        assert((await view.getByLabel("API 密钥", { exact: true }).inputValue()) === "", "Saving must not expose the stored key")
        await view.reload()
        await view.getByRole("heading", { name: "AI 设置", exact: true }).waitFor()
        await custom()
        await ids.nth(1).waitFor()
        assert(
            (await ids.evaluateAll((elements) => elements.map((element) => element.value))).includes("test-alt-model"),
            "Multiple model IDs must survive a reload",
        )
        assert(
            (await labels.evaluateAll((elements) => elements.map((element) => element.value))).includes("备用本地模型"),
            "Display names must survive a reload",
        )
        await view.getByRole("button", { name: "将 备用本地模型 设为默认", exact: true }).click()
        await view.getByRole("button", { name: "保存配置", exact: true }).click()
        await view.getByText("配置已保存。", { exact: true }).waitFor()
        assert(
            (await readActive()).defaultModel === "test-alt-model",
            "The default model must be persisted",
        )
        await view.screenshot({ path: ".playwright-cli/ai-models-desktop.png", fullPage: true })
        for (const width of [720, 390]) {
            await view.setViewportSize({ width, height: 1000 })
            const size = await view.evaluate(() => ({ width: innerWidth, content: document.documentElement.scrollWidth }))
            assert(size.content <= size.width + 1, "Model editor overflows at " + width)
        }
        await view.screenshot({ path: ".playwright-cli/ai-models-mobile.png", fullPage: true })
        const originalRow = view.getByRole("group").filter({ has: view.getByRole("button", { name: "测试模型 test-model", exact: true }) }).last()
        assert((await alternate.getByRole("button", { name: "测试模型 test-alt-model", exact: true }).count()) === 0,
            "The footer already tests the default model")
        await originalRow.getByRole("button", { name: "测试模型 test-model", exact: true }).click()
        const originalTest = view.getByRole("button", { name: "重新测试模型 test-model", exact: true })
        await originalTest.waitFor()
        await view.getByText("连接成功", { exact: true }).waitFor()
        await assertFeedbackAtButton(originalTest)
        assert(
            (await view.getByRole("group", { name: "配置操作", exact: true }).getByText("连接成功", { exact: true }).count()) === 0,
            "A row test must not also show its result at the footer",
        )
        await view.screenshot({ path: ".playwright-cli/ai-test-feedback-mobile.png", fullPage: true })
        await view.setViewportSize({ width: 1440, height: 1000 })
        const generated = []
        await view.route("**/api/assistant/turns", async (route) => {
            generated.push(route.request().postDataJSON())
            await route.continue()
        })
        await openWorkspaceCreation(view)
        await view.getByRole("textbox", { name: "描述你想完成的业务任务", exact: true }).fill("查看记录")
        const chooser = view.getByLabel("生成模型", { exact: true })
        await chooser.selectOption(JSON.stringify({ provider: "custom", serviceId, modelId: "test-model" }))
        await view.getByRole("button", { name: "选择数据源", exact: true }).click()
        await view.getByLabel("选择 验收测试库", { exact: true }).check()
        await view.getByRole("button", { name: "确认选择", exact: true }).click()
        await view.screenshot({ path: ".playwright-cli/ai-models-create.png", fullPage: true })
        await view.getByRole("button", { name: "发送", exact: true }).click()
        await view.getByRole("heading", { name: "记录工作台", exact: true }).waitFor()
        assert(
            generated[0].aiModel.provider === "custom" && generated[0].aiModel.modelId === "test-model",
            "Creation must send the selected provider and exact model ID",
        )
        assert(JSON.parse(await chooser.inputValue()).modelId === "test-model", "The chosen model must carry into the editor")
        assert(
            (await readActive()).defaultModel === "test-alt-model",
            "Per-request selection must not change the global default",
        )
        await chooser.selectOption(JSON.stringify({ provider: "custom", serviceId, modelId: "test-alt-model" }))
        await view.getByLabel("描述工作台需求", { exact: true }).fill("增加图表")
        const savedResponse = view.waitForResponse(
            (response) => response.url() === origin + "/api/workspaces" && response.request().method() === "POST",
        )
        await view.getByRole("button", { name: "发送", exact: true }).click()
        await view.getByRole("dialog", { name: "确认工作台变更" }).getByRole("button", { name: "确认并保存" }).click()
        await view.getByText("已自动保存", { exact: true }).waitFor()
        await view.getByText("各状态记录数", { exact: true }).waitFor()
        assert(
            generated[1].aiModel.modelId === "test-alt-model" && generated[1].editor.document,
            "Editing must use the selected model and preserve the current document",
        )
        workspaceId = (await (await savedResponse).json()).id
        await view.getByRole("button", { name: "模型服务", exact: true }).first().click()
        await custom()
        await view.getByRole("switch", { name: "启用 备用本地模型", exact: true }).uncheck()
        await view.getByRole("button", { name: "保存配置", exact: true }).click()
        await view.getByText("配置已保存。", { exact: true }).waitFor()
        const changed = await readActive()
        assert(changed.defaultModel === "test-model", "Disabling the default must choose another enabled model")
        await openWorkspaceCreation(view)
        await chooser.waitFor()
        assert(
            !(await chooser.locator("option").allTextContents()).some((text) => text.includes("test-alt-model")),
            "Disabled models must not appear as choices",
        )
        await view.getByRole("button", { name: "模型服务", exact: true }).first().click()
        await custom()
        await view.getByRole("button", { name: "添加模型", exact: true }).click()
        await labels.nth(2).fill("重复模型")
        await ids.nth(2).fill("constructor")
        assert(
            (await view.getByRole("group", { name: "模型 重复模型", exact: true }).getByText("连接成功", { exact: true }).count()) === 0,
            "Untested custom IDs must not inherit a successful test state",
        )
        await ids.nth(2).fill("test-model")
        await view.getByRole("button", { name: "保存配置", exact: true }).click()
        await view.getByText("同一服务不能配置重复的模型 ID。", { exact: true }).waitFor()
        assert((await ids.nth(2).getAttribute("aria-invalid")) === "true", "Duplicate IDs must have a field error")
        await view.getByRole("button", { name: "移除模型 重复模型", exact: true }).click()
        await view.getByRole("button", { name: "移除模型 备用本地模型", exact: true }).click()
        const firstLabel = await labels.first().inputValue()
        await view.getByRole("switch", { name: "启用 " + firstLabel, exact: true }).uncheck()
        await view.getByRole("button", { name: "保存配置", exact: true }).click()
        await view.getByText("请启用至少一个模型，并将已启用的模型设为默认。", { exact: true }).waitFor()
        await view.getByRole("switch", { name: "启用 " + firstLabel, exact: true }).check()
        await view.getByRole("button", { name: "保存配置", exact: true }).click()
        await view.getByText("配置已保存。", { exact: true }).waitFor()
        await view.getByRole("button", { name: "返回服务列表" }).click()
        await view.getByRole("button", { name: "添加服务" }).click()
        assert(
            (await ids.evaluateAll((elements) => elements.map((element) => element.value))).join(",") === "deepseek-flash",
            "DeepSeek must preset only deepseek-flash",
        )
        assert(errors.length === 0, "Browser errors: " + errors.join("; "))
        return {
            modelCrud: true,
            perModelTest: true,
            visibleTestFeedback: true,
            savedKeyStatus: true,
            defaultModel: true,
            disabledModelFiltering: true,
            duplicateValidation: true,
            generationSelection: true,
            editorSelection: true,
            deepseekFlashOnly: true,
            mobile: true,
            aiProvider: "local test stub",
            pageErrors: errors.length,
        }
    } finally {
        if (workspaceId) {
            const workspaceUrl = origin + "/api/workspaces/" + workspaceId
            const { revision } = await (await view.request.get(workspaceUrl)).json()
            assert((await view.request.delete(workspaceUrl, { headers, data: { revision } })).ok(), "Workspace cleanup failed")
        }
        if (original?.configured) {
            const { providers } = await (await view.request.get(origin + "/api/settings/ai/providers")).json()
            const current = providers.find((profile) => profile.provider === "custom")
            const restored = await view.request.put(origin + "/api/settings/ai/providers", {
                headers,
                data: {
                    provider: "custom",
                    serviceId: original.serviceId,
                    serviceName: original.serviceName,
                    revision: current.revision,
                    baseUrl: original.baseUrl,
                    models: original.models,
                    defaultModel: original.defaultModel,
                    apiKey: "test-only-key",
                },
            })
            assert(restored.ok(), "Provider cleanup failed")
        }
        if (activeProvider) await view.request.post(origin + "/api/settings/ai/active", { headers, data: { provider: activeProvider.provider, serviceId: activeProvider.serviceId } })
        await context.close()
    }
}
