import assert from "node:assert/strict"
import { button, by, region, watchEdits } from "./fixtures/transform-editor.js"
import { proposals } from "./fixtures/transform-proposals.ts"
import { componentScenario, namedFields } from "./fixtures/transform-workspace.js"

async function namedInputs(page, edit) {
    const [target] = namedFields
    const scope = edit.dialog.getByLabel("处理范围")
    const rows = edit.dialog.locator("ol li")
    const expected = ["1-Alpha-new-101-21", "2-Beta-done-102-21", "3-Gamma-new-103-21"]
    await edit.preview(proposals.namedRow)
    assert.deepEqual(await rows.allTextContents(), expected)
    await edit.cancel()
    await edit.preview(proposals.namedPage)
    assert.deepEqual(await rows.allTextContents(), ["new-10", "done-10", "new-10"])
    await edit.cancel()
    await edit.preview(proposals.namedValue)
    assert.deepEqual(await rows.allTextContents(), ["string-new", "string-done", "string-new"])
    await edit.cancel()
    await edit.preview(proposals.namedRow)
    assert.deepEqual(await rows.allTextContents(), expected, "switching back must restore all fields")
    await edit.write(edit.activate)
    await page.reload()
    await by(region(page, "按字段名读取"), "cell", expected[0]).waitFor()
    await edit.open("按字段名读取", target)
    await edit.loaded(proposals.namedRow.source)
    assert.equal(await scope.inputValue(), "row")
    assert.equal(await edit.dialog.getByRole("checkbox").count(), 0)
    await edit.cancel()
    await edit.propose(proposals.indices)
    await edit.trial.click()
    await button(edit.dialog, "确认替换并启用").waitFor()
    assert.deepEqual(await rows.allTextContents(), ["new-101-0", "done-102-1", "new-103-2"])
    await edit.cancel()
    await edit.unchanged()
}

async function protectedInputs(page, edit) {
    const title = "排除受保护列"
    const table = region(page, title)
    await edit.apply(proposals.hide)
    await edit.apply(proposals.flag)
    await by(table, "cell", "标记-2").first().waitFor()
    await by(table, "cell", "已隐藏").waitFor()
    await edit.open(title, "状态 标签")
    assert.equal(await edit.dialog.getByLabel("目标字段").locator('option[value="a"]').count(), 0)
    await edit.cancel()
    // Sharing a query must not grant hidden or implicitly excluded sibling fields.
    const keys = "c,d,e,f,id,index,状态 标签"
    await edit.preview(proposals.rowKeys)
    assert.deepEqual(await edit.dialog.locator("ol li").allTextContents(), [keys, keys, keys])
    await edit.cancel()
    await edit.preview(proposals.pageKeys)
    assert.deepEqual(await edit.dialog.locator("ol li").allTextContents(), [keys, keys, keys])
    await edit.write(edit.activate)
    await page.reload()
    await by(table, "cell", keys).nth(2).waitFor()
    await by(table, "cell", "标记-2").first().waitFor()
    await edit.unchanged()

    // Removing a sibling cannot silently expand the previous grant.
    await edit.open(title, "b")
    await button(edit.dialog, "移除脚本").click()
    const checkEdits = watchEdits(page)
    await edit.write(button(edit.dialog, "确认移除"))
    await by(table, "cell", keys).nth(2).waitFor()
    await page.reload()
    await by(table, "cell", keys).nth(2).waitFor()
    assert.equal(await by(table, "cell", "标记-2").count(), 0)
    checkEdits(["write"])
    await edit.open(title, "状态 标签")
    await edit.loaded(proposals.pageKeys.source)
    assert.equal(await edit.dialog.getByLabel("处理范围").inputValue(), "page")
    await edit.preview()
    assert.deepEqual(await edit.dialog.locator("ol li").allTextContents(), [keys, keys, keys])
    await edit.cancel()
    const expanded = "b," + keys
    await edit.propose(proposals.pageKeys)
    await edit.trial.click()
    await button(edit.dialog, "确认替换并启用").waitFor()
    assert.deepEqual(await edit.dialog.locator("ol li").allTextContents(), [expanded, expanded, expanded])
    await edit.write(button(edit.dialog, "确认替换并启用"))
    await by(table, "cell", expanded).nth(2).waitFor()
    await edit.unchanged()
}

export default function transformFields(page, origin) {
    return componentScenario(page, origin, async edit => {
        await namedInputs(page, edit)
        console.log("Ten approved fields, scope changes, save, reload and page indices passed")
        await protectedInputs(page, edit)
        console.log("Protected inputs and explicit approval after removing a sibling script passed")
    })
}
