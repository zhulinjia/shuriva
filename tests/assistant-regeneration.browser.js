import assert from "node:assert/strict"
import { openTable } from "./fixtures/table-page.js"

// The two composers share recovery actions. Only intercept assistant responses,
// so source selection, component restrictions and navigation use the real UI.
export default async function regeneration(page, origin) {
    const { button, errors, writes } = await openTable(page, origin)
    const endpoint = origin + "/api/assistant/turns"
    const regenerate = button("重新生成")
    const restore = button("填入上次需求")
    const blocked = { kind: "question", blocked: "no_progress", text: "筛选条件未能绑定。", options: [] }
    const requests = []
    async function attempt(action, block) {
        await page.route(endpoint, route => {
            const input = route.request().postDataJSON()
            const trace = { requestId: input.requestId, traceId: crypto.randomUUID() }
            requests.push(input)
            return route.fulfill(block ? { json: { ...trace, dialogueRef: trace.traceId, blocks: [block] } }
                : { status: 409, json: { ...trace, error: "无法恢复之前的对话。", code: "ai_dialogue_unavailable",
                    stage: "input", action: "none", retryable: false } })
        }, { times: 1 })
        const done = page.waitForResponse(endpoint)
        await action()
        const result = await (await done).json()
        if (block) await page.getByText(block.text, { exact: true }).last().waitFor()
        else await page.getByText(/无法恢复之前的对话/).waitFor()
        return { request: requests.at(-1), result }
    }
    const send = (input, text, block) => attempt(async () => {
        await input.fill(text)
        await input.press("Enter")
    }, block)

    await button("交给 AI 修改：记录表").click()
    await button("仅限此组件").click()
    const edit = page.getByLabel("描述工作台需求", { exact: true })
    const first = await send(edit, "添加状态筛选", blocked)
    const retried = await attempt(() => regenerate.click(), { ...blocked, text: "仍未完成。" })
    assert.equal(retried.request.editor.targetComponentId, "list")
    assert.deepEqual(retried.request.datasourceIds, first.request.datasourceIds)
    assert.equal(retried.request.instruction, first.request.instruction)
    assert.equal(retried.request.conversationId, first.request.conversationId)
    assert.equal(retried.request.dialogueRef, first.result.dialogueRef)
    assert.notEqual(retried.request.requestId, first.request.requestId)
    assert.equal(retried.request.continuation, undefined)
    await send(edit, "保留列顺序", undefined)
    await restore.click()
    assert.equal(await edit.inputValue(), "添加状态筛选\n保留列顺序")
    assert.equal(requests.length, 3)
    const resubmitted = await attempt(() => edit.press("Enter"), { kind: "text", text: "已收到补充。", refs: [] })
    assert.equal(resubmitted.request.dialogueRef, undefined)
    assert.equal(resubmitted.request.editor.targetComponentId, "list")
    assert.equal(resubmitted.request.continuation, undefined)
    assert.ok(writes.every(url => url === endpoint))

    await page.goto(origin + "/community?workspace=new")
    await button("选择数据源").click()
    await page.getByLabel("选择 验收测试库").check()
    await button("确认选择").click()
    await page.getByLabel("生成模型", { exact: true }).waitFor()
    const create = page.getByRole("textbox", { name: "描述你想完成的业务任务" })
    const instruction = "创建一个订单管理工作台，可以搜索订单号，按订单状态筛选。"
    const original = await send(create, instruction, blocked)
    await create.fill("尚未提交")
    assert.equal(await regenerate.count(), 0)
    await create.fill("")
    const again = await attempt(() => regenerate.click(), { ...blocked, text: "绑定未通过。" })
    assert.equal(again.request.instruction, instruction)
    assert.equal(again.request.dialogueRef, original.result.dialogueRef)
    assert.equal(again.request.continuation, undefined)
    await send(create, "重试一下", undefined)
    assert.equal(await create.inputValue(), "重试一下")
    const count = requests.length
    await restore.click()
    assert.equal(await create.inputValue(), instruction + "\n重试一下")
    assert.equal(requests.length, count)
    assert.equal(await restore.count(), 0)
    const refilled = await attempt(() => create.press("Enter"), {
        kind: "question", text: "选择范围", options: [{ label: "按当前范围继续" }], choicesRef: "strict-choice",
    })
    assert.equal(refilled.request.conversationId, original.request.conversationId)
    assert.equal(refilled.request.dialogueRef, undefined)
    await button("按当前范围继续").click()
    const picked = await attempt(() => button("发送").click(), { ...blocked, text: "选项已失效。" })
    assert.equal(picked.request.continuation.choicesRef, "strict-choice")
    assert.equal(await regenerate.count(), 0)
    await send(create, "私有请求", { ...blocked, text: "私有结果不可用。", privateContext: true })
    assert.equal(await regenerate.count(), 0)
    await send(create, "继续", undefined)
    assert.equal(await restore.count(), 0)
    assert.deepEqual(errors, [])
}
