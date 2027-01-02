import assert from "node:assert/strict"
import test from "node:test"
import { TurnBudget } from "../../server/ai/model-budget.js"
import { projectStep } from "../../server/ai/step-context.js"
const b = { id: "b", requirement: "说明状态口径" }
const blocked = { id: "b", status: "blocked", dependsOn: ["a"], reason: "口径未定", suggestion: "核对状态字典" }
test("normal projections preserve user messages and link only exact full quotes to their own cursor", () => {
    const requirement = "按全部原始字段对照处理状态，仅查看，不自动分派。".repeat(5)
    const instruction = "保留前面的限制，按方案生成"
    const note = { cursor: 1, role: "user", kind: "decision", text: requirement }
    const other = [
        { ...note, cursor: 0 },
        { ...note, role: "assistant" },
        { ...note, text: requirement.slice(1), before: requirement[0] },
        { ...note, text: "不分派", after: "，也不写入。" },
    ]
    const prompt = { instruction, historySize: 3,
        dialogue: [{ cursor: 0, user: "更早的要求" }, { cursor: 1, user: requirement }, { cursor: 2, user: "暂缓修改" }],
        taskProgress: { items: [{ id: "a", requirement, status: "pending" }, { ...b, ...blocked }] },
        workingMemory: [note, ...other] }
    const original = structuredClone(prompt)
    const normal = projectStep(prompt, undefined, new TurnBudget(), false, false)
    assert.ok(normal.bytes < normal.sourceBytes)
    assert.deepEqual(normal.view.dialogue, prompt.dialogue)
    assert.deepEqual(normal.view.workingMemory, [{ cursor: 1, role: "user", kind: "decision", textFrom: "dialogue[cursor=1].user" }, ...other])
    assert.deepEqual(normal.view.taskProgress, prompt.taskProgress)
    const tight = projectStep(prompt, undefined, new TurnBudget(), true, false)
    assert.equal(tight.view.instruction, instruction)
    assert.deepEqual(tight.view.workingMemory, [note, ...other.filter(n => n.role === "user")])
    assert.deepEqual(prompt, original)
})

test("the model's classification cannot discard a user's decision or the surrounding negation", () => {
    const misclassified = { cursor: 2, kind: "proposal", role: "user", before: "明确不要", text: "分派", after: "，保持只读" }
    const prompt = { instruction: "继续", workingMemory: [misclassified, { role: "assistant", kind: "proposal", text: "可增加入口" }] }
    assert.deepEqual(projectStep(prompt, undefined, new TurnBudget(), true, false).view.workingMemory, [misclassified])
})
