import assert from "node:assert/strict"

const role = (scope, type, name) => scope.getByRole(type, { name, exact: true })
const button = (scope, name) => role(scope, "button", name)
const syntax = "请用显示脚本，把验收列表的 name 改成等长的星号"
const entry = "请用显示脚本生成匿名编号，检查多个函数的入口"
const repeated = "请用显示脚本，把验收列表的 name 只保留末尾两个字"
const runtime = "请用显示脚本，把验收列表的 name 改成首字"
const valid = "请用显示脚本，把验收列表的 name 改成长度、同一行的 id 和 status"

export async function setup(page, api, headers) {
    const login = await page.request.post(api + "/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const [source] = await (await page.request.get(api + "/datasources")).json()
    const created = await page.request.post(api + "/workspaces", { headers, data: {
        title: "助手脚本验收", version: 3,
        queries: [
            {
                id: "q",
                table: "records",
                fields: ["id", "name", "status"],
                datasourceId: source.id,
                operation: { id: "data.query", version: 2 },
                sql: "SELECT id, name, status FROM records ORDER BY id ASC",
                identity: "id",
            },
            {
                id: "trend",
                table: "orders",
                datasourceId: source.id,
                fields: ["period", "total"],
                operation: { id: "data.query", version: 2 },
                sql: "SELECT DATE(placed_day) AS period, COUNT(id) AS total FROM orders GROUP BY DATE(placed_day)",
                timeAxis: { field: "placed_day", as: "period", unit: "day" },
                annotations: { measures: [{ field: "id", fn: "count", as: "total" }], dimensions: ["period"] },
            },
        ],
        components: [
            { id: "list", title: "验收列表", type: "table", queryId: "q" },
            { id: "trend", title: "订单趋势", type: "chart", chartType: "bar", xField: "period", yField: "total", queryId: "trend" },
        ],
    } })
    assert.equal(created.status(), 201)
    return created.json()
}

// Only the model's HTTP replies are scripted. Requests, session checks, SQLite reads, browser Worker and writes are real.
export default async function transformAI(page, origin) {
    page.setDefaultTimeout(12_000)
    await page.setViewportSize({ width: 1366, height: 720 })
    const api = origin + "/api"
    const headers = { origin, "x-shuriva-request": "1", "x-shuriva-transforms": "6" }
    const initial = await setup(page, api, headers)
    const endpoint = api + "/workspaces/" + initial.id
    const turns = api + "/assistant/turns"
    const repair = api + "/assistant/transform-repair"
    const cancel = api + "/assistant/transform-cancel"
    const trial = api + "/workspaces/transforms/trial"
    const dialog = role(page, "dialog", "显示脚本")
    const prompt = page.getByLabel("描述工作台需求", { exact: true })
    const errors = []
    const corrections = []
    const trials = []
    const reads = []
    const writes = []
    let sourceReads = 0
    const steps = []
    page.on("pageerror", (error) => errors.push(error.name))
    page.on("request", (request) => {
        if (request.url() === api + "/workspaces/transforms/source") sourceReads++
        if (request.url() === repair) corrections.push(request.postDataJSON())
        if (request.url() === trial) trials.push(request.postDataJSON().proposalRef)
        if (request.headers()["x-shuriva-transform-read"] === "1") reads.push(request.url())
        if (request.url() === endpoint && request.method() === "PUT") writes.push(request.postDataJSON())
    })
    async function checkSteps() {
        const result = await (await page.request.get(origin + "/test-info")).json()
        assert.deepEqual(result.transformSteps, steps)
        assert.equal(result.generationRequests, steps.length, "unexpected model call")
        assert.equal(result.unexpectedRequests, 0)
    }
    async function unchanged() {
        const response = await page.request.get(endpoint, { headers })
        assert.equal(response.status(), 200)
        const fresh = await response.json()
        assert.equal(fresh.revision, initial.revision)
        assert.deepEqual(fresh.document, initial.document)
        assert.equal(writes.length, 0)
        await checkSteps()
    }
    async function submit(instruction) {
        await prompt.fill(instruction)
        const [response] = await Promise.all([page.waitForResponse(turns), button(page, "发送").click()])
        const reply = await response.json()
        assert.equal(response.status(), 200, "assistant failed: " + reply.code)
        assert.doesNotMatch(JSON.stringify(reply.blocks), /function transform|guest-only-|private-diagnostic/)
        if (reply.proposal) {
            assert.equal(response.headers()["cache-control"], "no-store")
            assert.ok(reply.blocks.length && reply.blocks.every((block) => block.kind === "text" && block.privateContext === true))
        }
        return reply.proposal
    }
    async function propose(instruction) {
        const expectedRepair = instruction === syntax || instruction === repeated || instruction === entry
        const previous = corrections.length
        const before = trials.length
        const [proposal, response] = await Promise.all([
            submit(instruction), expectedRepair ? page.waitForResponse(repair) : undefined,
        ])
        assert.equal(proposal?.candidate.componentId, "list")
        assert.equal(proposal.candidate.spec.target, "name")
        if (instruction === valid) {
            assert.equal(proposal.candidate.spec.scope, "row")
            assert.ok(!Object.hasOwn(proposal.candidate.spec, "inputs"))
        }
        assert.match(proposal.ref, /^[a-zA-Z0-9_-]{43}$/)
        steps.push("plan", "write")
        let ref = proposal.ref
        if (expectedRepair) {
            assert.equal(response.status(), 200)
            const next = await response.json()
            assert.deepEqual(next.candidate.spec, proposal.candidate.spec)
            assert.notEqual(next.ref, ref)
            const code = instruction === entry ? "contract_invalid" : "syntax_invalid"
            assert.deepEqual(corrections[previous], { ref, code })
            steps.push(code)
            ref = next.ref
        }
        await dialog.waitFor()
        const note = instruction === repeated ? "未通过自动检查" : instruction === entry ? "助手已修正函数入口"
            : expectedRepair ? "助手已修正语法" : "语法检查通过"
        await dialog.getByText(note, { exact: false }).waitFor()
        assert.equal(await dialog.getByLabel("目标字段", { exact: true }).inputValue(), "name")
        const code = dialog.getByLabel("脚本源码", { exact: true })
        assert.ok(await code.isVisible())
        assert.equal(await code.isEditable(), false)
        assert.ok(await dialog.getByLabel("处理范围", { exact: true }).isDisabled())
        assert.ok(await dialog.getByLabel("返回类型", { exact: true }).isDisabled())
        assert.ok((await code.inputValue()).length > 0)
        assert.equal(await button(dialog, "查看源码").count(), 0)
        assert.equal(sourceReads, 0, "proposals must display their own source without fetching saved scripts")
        assert.equal(trials.length, before, "automatic syntax check must not start a trial")
        assert.equal(corrections.length, previous + Number(expectedRepair))
        await unchanged()
        return { ref, initialRef: proposal.ref }
    }
    async function rejectedRepair(ref) {
        const response = await page.request.post(repair, { headers, data: { ref, code: "syntax_invalid" } })
        assert.equal(response.status(), 409)
        assert.equal((await response.json()).code, "workspace_transform_proposal_expired")
        await checkSteps()
    }
    async function dismiss(ref) {
        const [response] = await Promise.all([page.waitForResponse(cancel), button(dialog, "取消").click()])
        assert.equal(response.request().postDataJSON().ref, ref)
        await dialog.waitFor({ state: "hidden" })
        await unchanged()
    }
    async function preview(ref, expected = 200) {
        const [response] = await Promise.all([page.waitForResponse(trial), button(dialog, "试运行").click()])
        assert.equal(response.status(), expected, "unexpected trial authorization")
        assert.equal(trials.at(-1), ref)
        if (expected === 409) assert.equal((await response.json()).code, "workspace_transform_proposal_expired")
    }
    async function save(action) {
        const [response] = await Promise.all([
            page.waitForResponse((r) => r.request().method() === "PUT" && r.url() === endpoint), action(),
        ])
        assert.equal(response.status(), 200)
        const workspace = await response.json()
        assert.deepEqual(workspace.document.queries, initial.document.queries)
        assert.doesNotMatch(JSON.stringify(workspace), /function transform|guest-only-|private-diagnostic/)
        return workspace
    }

    await page.goto(origin + "/community?workspace=" + initial.id)
    await role(page, "cell", "Alpha").waitFor()
    await button(page, "展开 AI").click()

    const fixed = await propose(syntax)
    await rejectedRepair(fixed.initialRef)
    await rejectedRepair(fixed.ref)
    await preview(fixed.ref)
    await dialog.getByText("试运行成功", { exact: false }).waitFor()
    await dialog.getByText("****", { exact: true }).waitFor()
    await dismiss(fixed.ref)
    await role(page, "cell", "Alpha").waitFor()

    const selected = await propose(entry)
    await dismiss(selected.ref)
    await rejectedRepair(selected.ref)

    const stillInvalid = await propose(repeated)
    await dismiss(stillInvalid.ref)
    assert.equal(trials.length, 1, "cancelled proposal read data")
    await rejectedRepair(stillInvalid.ref)
    console.log("One syntax repair, repeated syntax rejection and discarded proposal passed")

    const failedRepair = "显示脚本修复失败验收"
    const [retired, failed] = await Promise.all([submit(failedRepair), page.waitForResponse(repair)])
    assert.ok(!failed.ok())
    steps.push("plan", "write", "syntax_invalid")
    await page.getByText(/脚本自动修复未完成，提案已取消/).waitFor()
    assert.equal(await prompt.inputValue(), failedRepair)
    assert.equal(await dialog.count(), 0)
    assert.equal(trials.length, 1)
    await rejectedRepair(retired.ref)
    await unchanged()

    const grain = page.getByLabel("时间粒度", { exact: true })
    // The same proposal follows the selected grain. All orders are in one month.
    for (const [unit, expected] of [["month", [14]], ["day", [2, 13]]]) {
        await grain.selectOption(unit)
        const before = trials.length
        const trend = await submit("用显示脚本把订单趋势的数量加一")
        steps.push("plan", "write")
        assert.equal(trend.candidate.componentId, "trend")
        await dialog.waitFor()
        assert.equal(await grain.inputValue(), unit)
        assert.equal(trials.length, before, "changing the grain must not try the script")
        await preview(trend.ref)
        await dialog.getByText("试运行成功", { exact: false }).waitFor()
        assert.deepEqual((await dialog.locator("ol li").allTextContents()).map(Number).sort((a, b) => a - b), expected)
        await dismiss(trend.ref)
    }

    const broken = await propose(runtime)
    await preview(broken.ref)
    await dialog.getByRole("alert").filter({ hasText: "试运行失败" }).waitFor()
    assert.doesNotMatch(await dialog.innerText(), /private-diagnostic/)
    await rejectedRepair(broken.ref)
    await dismiss(broken.ref)
    console.log("Post-trial failure did not call the model or persist a candidate")

    const stale = await propose(valid)
    // The live server has withdrawn the same ref as it would after expiry. The editor still holds the original offer.
    const withdrawn = await page.request.post(cancel, { headers, data: { ref: stale.ref } })
    assert.ok(withdrawn.ok())
    await preview(stale.ref, 409)
    await dialog.getByRole("alert").waitFor()
    if (await button(dialog, "试运行").isEnabled()) await preview(stale.ref, 409)
    assert.equal(await button(dialog, "启用并应用").count(), 0)
    await dismiss(stale.ref)

    const accepted = await propose(valid)
    assert.equal(await dialog.getByRole("checkbox").count(), 0)
    await preview(accepted.ref)
    await dialog.getByText("试运行成功", { exact: false }).waitFor()
    await dialog.getByText("guest-only-4-2-done", { exact: true }).waitFor()
    await unchanged()
    const [retry] = await Promise.all([page.waitForResponse(trial), button(dialog, "重新试运行").click()])
    assert.equal(retry.status(), 200)
    assert.equal(retry.request().postDataJSON().proposalRef, accepted.ref)
    await dialog.getByText("试运行成功", { exact: false }).waitFor()
    await unchanged()
    const saved = await save(() => button(dialog, "启用并应用").click())
    await dialog.waitFor({ state: "hidden" })
    assert.equal(saved.revision, initial.revision + 1)
    assert.equal(writes.length, 1)
    assert.equal(writes[0].transformChanges?.length, 1)
    const bindings = saved.document.components[0].transforms
    assert.equal(bindings?.[0]?.target, "name")
    assert.equal(bindings[0].scope, "row")
    assert.ok(!Object.hasOwn(bindings[0], "inputs"))
    await role(page, "cell", "guest-only-4-2-done").waitFor()
    await rejectedRepair(accepted.ref)

    const renamed = await save(async () => { assert.equal(await submit("把验收列表改名为调整后列表"), undefined) })
    steps.push("rename")
    assert.equal(renamed.revision, saved.revision + 1)
    assert.equal(writes.length, 2)
    assert.equal(writes[1].transformChanges, undefined)
    assert.deepEqual(renamed.document.components[0].transforms, bindings)
    await page.reload()
    await role(role(page, "region", "调整后列表"), "cell", "guest-only-4-2-done").waitFor()
    if (!await prompt.isVisible()) await button(page, "展开 AI").click()
    const batch = await submit("请用显示脚本把调整后列表的 id 和 status 两列加前缀")
    assert.equal(batch?.additional?.length, 1)
    steps.push("plan", "write", "write")
    const group = role(page, "dialog", "核对 2 项显示脚本")
    const readCount = reads.length
    await button(group, "试运行 2 项").click()
    await group.getByText("guest-only-batch-2", { exact: true }).first().waitFor()
    await group.getByText("guest-only-batch-done", { exact: true }).first().waitFor()
    assert.equal(reads.length, readCount + 1, "the two scripts must share one current snapshot")
    assert.deepEqual(trials.slice(-2), [batch.ref, batch.additional[0].ref])
    assert.equal(writes.length, 2)
    const completed = await save(() => button(group, "确认启用 2 项").click())
    assert.equal(completed.revision, renamed.revision + 1)
    assert.equal(writes[2].transformChanges.length, 2)
    await group.waitFor({ state: "hidden" })
    await page.reload()
    await role(page, "cell", "guest-only-batch-2").waitFor()
    await role(page, "cell", "guest-only-batch-done").first().waitFor()
    await role(page, "cell", "guest-only-4-2-done").waitFor()
    assert.doesNotMatch(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage])), /function transform|guest-only-|private-diagnostic/)
    await checkSteps()
    assert.deepEqual(errors, [])
}
