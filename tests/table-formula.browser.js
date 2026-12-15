import assert from "node:assert/strict"
import { openTable } from "./fixtures/table-page.js"

export default async function tableFormula(page, origin) {
    page.setDefaultTimeout(10_000)
    await page.clock.install()
    const { id, button, cell, errors, writes } = await openTable(page, origin, {
        columns: [{ field: "name", label: "姓名", width: 170 }],
    })
    const url = origin + "/api/workspaces/" + id
    const checkUrl = origin + "/api/workspaces/display-formula"
    const getSaved = async () => (await page.request.get(url)).json()
    const initial = await getSaved()
    const sheet = page.getByRole("dialog", { name: "列设置" })
    const action = (name) => sheet.getByRole("button", { name, exact: true })
    const input = sheet.getByLabel("显示公式", { exact: true })
    const apply = action("应用显示规则")
    const source = 'v1.startsWith("A") && v1.endsWith("a") ? "第一组" : v1'
    const rules = (workspace) => workspace.document.components[0].columns[0].displayPlan.rules
    const checks = []
    const changes = []
    page.on("request", (request) => {
        if (request.url() === checkUrl) checks.push(request.postDataJSON())
        if (request.url() === url && request.method() === "PUT") changes.push(request.postDataJSON())
    })

    async function open(rule) {
        await button("列设置").click()
        await action("设置列 姓名").click()
        await sheet.getByText("表头与格式", { exact: true }).click()
        await sheet.getByText("满足条件时显示", { exact: true }).click()
        if (rule) await action("修改第 " + rule + " 条显示规则").click()
        await action("高级公式").click()
        await input.waitFor()
    }

    async function check(formula, valid) {
        const previousWrites = writes.length
        await input.fill(formula)
        assert.ok(await apply.isDisabled(), "editing a previously checked source must invalidate that result")
        const pending = page.waitForResponse((response) => response.url() === checkUrl)
        await action("检查公式").click()
        const response = await pending
        assert.equal(response.status(), 200, await response.text())
        assert.deepEqual(checks.at(-1), { source: formula })
        const result = await response.json()
        assert.equal(result.ok, valid)
        if (valid) {
            await sheet.getByText(/规则摘要/).waitFor()
            await sheet.getByText(/当前页预计命中\s*1\s*条/).waitFor()
            assert.ok(await apply.isEnabled())
        } else {
            const error = sheet.getByRole("alert").filter({ hasText: /第\s*\d+\s*行.*第\s*\d+\s*列/ })
            await error.waitFor()
            assert.doesNotMatch(await error.innerText(), /private-/)
            assert.ok(!await apply.isVisible() || await apply.isDisabled())
            assert.equal(await input.evaluate((node) => node.value.slice(node.selectionStart, node.selectionEnd)), ")")
        }
        assert.equal(writes.length, previousWrites)
    }

    async function commit() {
        const pending = page.waitForResponse((response) => response.url() === url && response.request().method() === "PUT")
        await apply.click()
        const response = await pending
        assert.equal(response.status(), 200, await response.text())
        const saved = await response.json()
        assert.equal(saved.revision, initial.revision + changes.length)
        assert.deepEqual(saved.document.queries, initial.document.queries)
        const plain = structuredClone(saved.document)
        delete plain.components[0].columns[0].displayPlan
        assert.deepEqual(plain, initial.document)
        assert.doesNotMatch(JSON.stringify([changes, saved.document]), /v1\.|"source"|"formula"|private-/)
        if (await sheet.isVisible()) await action("完成").click()
        await sheet.waitFor({ state: "hidden" })
        return saved
    }

    await open()
    await sheet.getByLabel("公式示例", { exact: true }).selectOption("compound")
    assert.match(await input.inputValue(), /startsWith.*&&.*endsWith/)
    await input.fill("")
    await sheet.getByLabel("插入函数", { exact: true }).selectOption("emailDomain")
    assert.match(await input.inputValue(), /^emailDomain\(v1,.+\? "-" : v1$/)
    await input.fill("界".repeat(683))
    await sheet.getByRole("alert").filter({ hasText: "2048" }).waitFor()
    assert.ok(await action("检查公式").isDisabled())
    assert.deepEqual(checks, [])
    await check(source, true)
    await action("普通条件").click()
    await action("高级公式").click()
    assert.equal(await input.inputValue(), source)
    assert.ok(await apply.isDisabled(), "a mode switch must retain the source, not an obsolete validation")

    // Hold a real check until the local deadline, then release it after cancellation.
    const blocked = Promise.withResolvers()
    await page.route(checkUrl, (route) => blocked.resolve(route), { times: 1 })
    await action("检查公式").click()
    const delayed = await blocked.promise
    await page.clock.fastForward(10_100)
    await sheet.getByRole("alert").filter({ hasText: "公式检查超时" }).waitFor()
    assert.equal(await input.inputValue(), source)
    assert.ok(await action("检查公式").isEnabled())
    await delayed.continue()
    assert.ok(await apply.isDisabled())
    assert.deepEqual(writes, [])
    await action("设置列 id").click()
    await action("设置列 姓名").click()
    await sheet.getByText("表头与格式", { exact: true }).click()
    await sheet.getByText("满足条件时显示", { exact: true }).click()
    await action("高级公式").click()
    assert.equal(await input.inputValue(), "", "a draft belongs to one column")
    await check('v1.startsWith("private-token") &&\n) ? "private-text" : v1', false)
    assert.deepEqual(await getSaved(), initial)
    await check(source, true)
    const first = await commit()
    assert.equal(rules(first).length, 1)
    assert.equal(rules(first)[0].when.op, "all")
    await cell("第一组").waitFor()
    await cell("Beta").waitFor()
    await cell("Gamma").waitFor()
    await page.reload()
    await cell("第一组").waitFor()

    // A template copies the checked structure. Changing its parameters never edits the source rule.
    await open()
    await sheet.getByLabel("复用规则", { exact: true }).selectOption("0")
    const template = await input.inputValue()
    assert.match(template, /startsWith/)
    assert.match(template, /endsWith/)
    assert.match(template, /第一组/)
    const secondSource = template.replace('"A"', '"B"').replace("第一组", "第二组")
    await check(secondSource, true)
    const second = await commit()
    assert.equal(rules(second).length, 2)
    assert.deepEqual(rules(second)[0], rules(first)[0])
    assert.notEqual(rules(second)[1].id, rules(first)[0].id)
    await cell("第一组").waitFor()
    await cell("第二组").waitFor()

    await open(2)
    const prior = await input.inputValue()
    assert.match(prior, /第二组/)
    const unsaved = prior.replace("第二组", "未提交")
    await input.fill(unsaved)
    await action("普通条件").click()
    await action("高级公式").click()
    assert.equal(await input.inputValue(), unsaved)
    await action("修改第 1 条显示规则").click()
    await action("高级公式").click()
    assert.match(await input.inputValue(), /第一组/)
    await input.fill(unsaved)
    await action("取消修改").click()
    await action("高级公式").click()
    assert.equal(await input.inputValue(), "", "canceling must clear the previous rule's draft")
    await action("修改第 2 条显示规则").click()
    await action("高级公式").click()
    assert.equal(await input.inputValue(), prior)
    await check(prior.replace("第二组", "调整后"), true)
    const updated = await commit()
    assert.deepEqual(rules(updated), [rules(first)[0], { ...rules(second)[1], then: { op: "literal", value: "调整后" } }])
    const checked = checks.length
    await page.route(checkUrl, (route) => route.abort())
    await page.reload()
    await cell("第一组").waitFor()
    await cell("调整后").waitFor()
    await cell("Gamma").waitFor()
    assert.equal(checks.length, checked, "ordinary reads should not check a saved formula again")
    assert.deepEqual((await getSaved()).document, updated.document)
    assert.deepEqual(writes, [url, url, url])
    assert.deepEqual(errors, [])
}
