import assert from "node:assert/strict"
import test from "node:test"
import { listWorkspaces, getWorkspace, duplicateWorkspace, renameWorkspace } from "../../src/services/mock/service.js"

test("a failed demo write preserves both the stored snapshot and changes from other tabs", async (t) => {
    let raw: string | null = null
    let full = false
    const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
    Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: {
            getItem: () => raw,
            setItem: (_key: string, value: string) => {
                if (full) throw new Error("test quota")
                raw = value
            },
        },
    })
    t.after(() => {
        if (original) Object.defineProperty(globalThis, "localStorage", original)
        else Reflect.deleteProperty(globalThis, "localStorage")
    })

    const [first] = await listWorkspaces()
    assert.ok(first)
    await renameWorkspace(first.id, "本页初次保存")
    const external = JSON.parse(raw!)
    external.workspaces.find((entry: { id: string }) => entry.id === first.id).title = "另一标签的新名称"
    const saved = JSON.stringify(external)
    raw = saved
    full = true
    await assert.rejects(duplicateWorkspace(first.id), /存储不可用/)
    assert.equal(raw, saved)
    assert.equal((await getWorkspace(first.id))?.title, "另一标签的新名称")
    full = false
    const copy = await duplicateWorkspace(first.id)
    const workspaces = await listWorkspaces()
    assert.ok(workspaces.some(({ id }) => id === copy.id))
    assert.equal(workspaces.find(({ id }) => id === first.id)?.title, "另一标签的新名称")
})
