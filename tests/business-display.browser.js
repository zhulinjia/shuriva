import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"

export default async function businessDisplay(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const button = name => page.getByRole("button", { name, exact: true })
    const post = async (path, data) => {
        const response = await page.request.post(origin + path, { headers, data })
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    await post("/api/auth/login", { username: "admin", password: "shuriva" })
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const url = origin + "/api/datasources/" + source.id
    const { preferences, tables } = await (await page.request.get(url + "/schema")).json()
    const rule = { table: "records", status: "confirmed", description: "", fingerprint: tables.find(t => t.name === "records").fingerprint }
    const response = await page.request.put(url + "/metadata", { headers, data: { ...preferences, semantics: [
        { ...rule, id: randomUUID(), label: "金额", field: "id", displayScale: "cents", unit: "分" },
        { ...rule, id: randomUUID(), label: "状态", field: "status", dictionary: [{ value: "done", label: "已处理" }] },
    ] } })
    assert.ok(response.ok(), await response.text())
    const workspace = await post("/api/workspaces", { version: 2, title: "业务展示",
        queries: [{ id: "q", datasourceId: source.id, table: "records", fields: ["id", "status"] }],
        components: [{ id: "t", title: "列表", type: "table", queryId: "q" }] })
    await page.goto(origin + "/community?workspace=" + workspace.id)
    await button("调整布局").click()
    await button("管理组件 列表").click()
    await page.getByRole("menuitem", { name: "应用业务规则" }).click()
    await page.getByRole("checkbox", { name: /分转元/ }).check()
    await page.getByRole("checkbox", { name: /字典/ }).check()
    await button("应用到布局").click()
    await button("应用布局").click()
    await page.getByText("已自动保存", { exact: true }).waitFor()
    await page.reload()
    await page.getByRole("cell", { name: "0.02", exact: true }).waitFor()
    await page.getByText("已处理", { exact: true }).waitFor()
}
