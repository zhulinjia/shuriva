import assert from "node:assert/strict"
import { button } from "./transform-editor.js"

// The local fixture supplies only the model's replies. Exercise real proposals,
// browser trials, explicit activation, and the revision receipt.
export async function displayProposal(page, origin, id, instruction, field, options) {
    const prompt = page.getByLabel("描述工作台需求", { exact: true })
    if (!await prompt.isVisible()) await button(page, "展开 AI").click()
    await prompt.fill(instruction)
    const [turn] = await Promise.all([
        page.waitForResponse(origin + "/api/assistant/turns"), button(page, "发送").click(),
    ])
    assert.equal(turn.status(), 200)
    const { proposal } = await turn.json()
    assert.equal(proposal?.candidate.spec.target, field)
    return activateProposal(page, origin, id, proposal, options)
}

export async function activateProposal(page, origin, id, proposal, { repeat = false } = {}) {
    const dialog = page.getByRole("dialog", { name: "显示脚本", exact: true })
    await dialog.waitFor()
    for (const label of ["目标字段", "处理范围", "返回类型"]) {
        assert.ok(await dialog.getByLabel(label, { exact: true }).isDisabled())
    }
    const source = dialog.getByLabel("脚本源码", { exact: true })
    assert.equal(await source.inputValue(), proposal.candidate.source)
    assert.ok(await source.evaluate(node => node.readOnly))
    for (const action of repeat ? ["试运行", "重新试运行"] : ["试运行"]) {
        const [trial] = await Promise.all([
            page.waitForResponse(origin + "/api/workspaces/transforms/trial"), button(dialog, action).click(),
        ])
        assert.equal(trial.status(), 200)
        assert.equal(trial.request().postDataJSON().proposalRef, proposal.ref)
    }
    const [write] = await Promise.all([
        page.waitForResponse(response => response.url() === origin + "/api/workspaces/" + id && response.request().method() === "PUT"),
        button(dialog, "启用并应用").click(),
    ])
    assert.equal(write.status(), 200)
    await dialog.waitFor({ state: "hidden" })
    await button(page, "收起 AI").click()
    return write.json()
}
