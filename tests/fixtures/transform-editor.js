import assert from "node:assert/strict"

export const by = (scope, role, name) => scope.getByRole(role, { name, exact: true })
export const button = (scope, name) => by(scope, "button", name)
export const region = (scope, title) => by(scope, "region", title)
export const text = (scope, value) => scope.getByText(value, { exact: true })
export const headers = { "x-shuriva-request": "1", "x-shuriva-transforms": "6" }

export function captureCopies() {
    window.copies = []
    Object.defineProperty(navigator, "clipboard", {
        configurable: true, value: { async writeText(value) { window.copies.push(value) } },
    })
}

export async function runTransformScenario(page, origin, exercise) {
    page.setDefaultTimeout(10_000)
    await page.setViewportSize({ width: 1366, height: 700 })
    const errors = []
    page.on("pageerror", (error) => errors.push(error.message))
    await page.addInitScript(captureCopies)
    const response = await page.request.post(origin + "/api/auth/login", {
        data: { username: "admin", password: "shuriva" }, headers: { ...headers, origin },
    })
    assert.ok(response.ok())
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    await exercise(page, origin, source)
    const info = await (await page.request.get(origin + "/test-info")).json()
    assert.ok(info.transformSteps.length > 0)
    assert.equal(info.generationRequests, info.transformSteps.length)
    assert.ok(info.transformSteps.every(step => ["plan", "write", "contract_invalid", "syntax_invalid"].includes(step)))
    assert.equal(info.unexpectedRequests, 0)
    assert.deepEqual(errors, [])
}

export function editor(page, endpoint, initial) {
    const dialog = by(page, "dialog", "显示脚本")
    const code = dialog.getByLabel("脚本源码", { exact: true })
    const activate = button(dialog, "启用并应用")
    const trial = button(dialog, "试运行")
    const origin = new URL(endpoint).origin
    let current = initial
    let proposalRef
    async function open(title, field) {
        proposalRef = undefined
        await button(page, "显示脚本 · " + title).click()
        await dialog.waitFor()
        const target = dialog.getByLabel("目标字段", { exact: true })
        if (await target.inputValue() !== field) await target.selectOption(field)
    }
    async function loaded(expected) {
        await code.waitFor()
        await page.waitForFunction(([node, value]) => node.value === value && !node.disabled, [await code.elementHandle(), expected])
        assert.equal(await button(dialog, "查看源码").count(), 0)
        assert.ok(await code.evaluate(el => el.readOnly))
        for (const name of ["处理范围", "返回类型"]) assert.ok(await dialog.getByLabel(name, { exact: true }).isDisabled())
    }
    async function cancel() {
        await button(dialog, "取消").click()
        await dialog.waitFor({ state: "hidden" })
    }
    async function propose(reply, reveal) {
        const prompt = page.getByLabel("描述工作台需求", { exact: true })
        if (!await prompt.isVisible()) await button(page, "展开 AI").click()
        await prompt.fill(reply.instruction)
        const [response] = await Promise.all([
            page.waitForResponse(origin + "/api/assistant/turns"), button(page, "发送").click(),
        ])
        const result = await response.json()
        assert.equal(response.status(), 200, result.code)
        assert.equal(response.headers()["cache-control"], "no-store")
        const { proposal } = result
        const expected = current.document.components.find(c => c.title === reply.title)
        assert.equal(proposal?.candidate.componentId, expected.id, reply.instruction)
        assert.equal(proposal.candidate.source, reply.source)
        const { target, scope, output } = proposal.candidate.spec
        assert.deepEqual([target, scope, output], [reply.field, reply.scope, reply.output])
        assert.ok(!JSON.stringify(result.blocks).includes(reply.source))
        proposalRef = proposal.ref
        if (reveal) await reveal()
        await dialog.waitFor()
        await loaded(reply.source)
        assert.ok(await dialog.getByLabel("目标字段", { exact: true }).isDisabled())
        assert.equal(await dialog.getByLabel("处理范围", { exact: true }).inputValue(), scope)
        assert.equal(await dialog.getByLabel("返回类型", { exact: true }).inputValue(), output)
        assert.equal(await dialog.getByRole("checkbox").count(), 0)
        assert.doesNotMatch(await dialog.innerText(), /已包含目标字段|已选\s*\d+\s*个/)
        assert.equal(await activate.count(), 0, "each proposal requires a fresh trial")
    }
    async function preview(reply, reveal) {
        if (reply) await propose(reply, reveal)
        const [request] = await Promise.all([
            page.waitForRequest((item) => item.url().endsWith("/api/workspaces/transforms/trial")),
            trial.click(),
        ])
        assert.equal(Object.hasOwn(request.postDataJSON().spec, "inputs"), false)
        assert.equal(request.postDataJSON().proposalRef, proposalRef)
        await dialog.getByRole("status").filter({ hasText: "试运行成功" }).waitFor()
        assert.ok(await activate.isEnabled())
    }
    async function write(control, method = "PUT", addedRevisions = 1) {
        await control.waitFor()
        const [response] = await Promise.all([
            page.waitForResponse((item) => item.request().method() === method && item.url() === endpoint),
            control.click(),
        ])
        assert.equal(response.status(), 200, await response.text())
        const saved = await response.json()
        assert.equal(saved.revision, current.revision + addedRevisions)
        assert.deepEqual(saved.document.queries, initial.document.queries)
        const sibling = initial.document.components.find((item) => item.id === "other")
        if (sibling) assert.deepEqual(saved.document.components.find((item) => item.id === "other"), sibling)
        for (const component of saved.document.components) {
            for (const binding of component.transforms ?? []) assert.equal(Object.hasOwn(binding, "inputs"), false)
        }
        assert.doesNotMatch(JSON.stringify(saved), /function transform|=safe-/)
        current = saved
        await dialog.waitFor({ state: "hidden" })
        return saved
    }
    async function unchanged() {
        const stored = await page.request.get(endpoint, { headers })
        assert.equal(stored.status(), 200)
        const saved = await stored.json()
        assert.equal(saved.revision, current.revision)
        assert.deepEqual(saved.document, current.document)
    }
    async function apply(reply, reveal) {
        await preview(reply, reveal)
        return write(activate)
    }
    return { loaded, dialog, code, trial, activate, open, cancel, propose, preview, write, unchanged, apply }
}

export function watchEdits(page) {
    const events = []
    const observe = (request) => {
        if (request.method() === "PUT") events.push("write")
        if (request.url().endsWith("/api/workspaces/transforms/trial")) events.push("trial")
        if (request.url().endsWith("/api/workspaces/transforms/run") && request.postDataJSON().confirmed) events.push("confirm")
    }
    page.on("request", observe)
    return (expected) => {
        page.off("request", observe)
        assert.deepEqual(events, expected)
    }
}
