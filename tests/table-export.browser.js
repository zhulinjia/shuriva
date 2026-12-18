import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { parse } from "csv-parse/sync"
import { strFromU8, unzipSync } from "fflate"

async function prepare(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const path = origin + "/api/datasources/" + source.id
    const { preferences } = await (await page.request.get(path + "/schema")).json()
    const policy = await page.request.put(path + "/metadata", {
        headers, data: { ...preferences, access: { tables: [{ name: "records", columns: [{ name: "status", export: false }] }] } },
    })
    assert.ok(policy.ok(), await policy.text())
    const response = await page.request.post(origin + "/api/workspaces", {
        headers, data: {
            version: 2, title: "导出验收",
            queries: [{ id: "q", datasourceId: source.id, table: "records", fields: ["id", "name", "status"],
                orderBy: { field: "id", direction: "asc" }, limit: 2 }],
            components: [{ id: "list", type: "table", title: "记录表", queryId: "q", columns: [{ field: "id", hidden: true }] }],
        },
    })
    assert.equal(response.status(), 201, await response.text())
    return response.json()
}

async function cancelDownload(page, endpoint, dialog) {
    const release = Promise.withResolvers()
    const started = Promise.withResolvers()
    await page.route(endpoint, async route => {
        started.resolve()
        await release.promise
        await route.abort()
    }, { times: 1 })
    const canceled = page.waitForEvent("requestfailed", request => request.url() === endpoint)
    await dialog.getByRole("button", { name: "确认下载" }).click()
    await started.promise
    await dialog.getByRole("button", { name: "取消导出" }).click()
    await dialog.waitFor({ state: "hidden" })
    release.resolve()
    await canceled
}

export default async function tableExport(page, origin) {
    const { id } = await prepare(page, origin)
    const endpoint = origin + "/api/workspaces/" + id
    const requests = [], options = [], errors = [], downloads = []
    page.on("pageerror", error => errors.push(error.message))
    page.on("download", download => downloads.push(download.suggestedFilename()))
    page.on("request", request => {
        if (request.url() === endpoint + "/export-options") options.push(request.postDataJSON())
        if (request.url() === endpoint + "/export") requests.push(request.postDataJSON())
    })
    const button = name => page.getByRole("button", { name, exact: true })
    const dialog = page.getByRole("dialog", { name: /导出数据/ })
    const scope = dialog.getByLabel("导出范围")
    const open = async () => {
        await button("导出数据").click()
        await scope.waitFor()
    }
    const download = async () => {
        const [file] = await Promise.all([page.waitForEvent("download"), button("确认下载").click()])
        await dialog.waitFor({ state: "hidden" })
        assert.deepEqual(requests.at(-1).params, options.at(-1).params)
        return readFile(await file.path())
    }
    const csv = async () => parse(await download(), { bom: true })
    await page.goto(origin + "/community?workspace=" + id)
    await page.getByRole("cell", { name: "Beta" }).waitFor()
    assert.equal(await button("导出数据").count(), 1)
    assert.deepEqual(options, [])
    await open()
    assert.equal(await scope.inputValue(), "page")
    assert.equal(await dialog.getByRole("checkbox").count(), 2)
    assert.ok(await dialog.getByLabel("name").isChecked())
    assert.equal(await dialog.getByLabel("id", { exact: true }).isChecked(), false)
    await dialog.getByRole("button", { name: "清空" }).click()
    assert.ok(await button("确认下载").isDisabled())
    await dialog.getByLabel("name").check()
    assert.deepEqual(await csv(), [["name"], ["Alpha"], ["Beta"]])
    await open()
    await scope.selectOption("all")
    await dialog.getByText(/5000/).waitFor()
    assert.deepEqual(await csv(), [["name"], ["Alpha"], ["Beta"], ["Gamma"]])
    const second = page.getByRole("checkbox", { name: "选择第 2 行" })
    await second.click()
    await open()
    assert.equal(await scope.inputValue(), "selected")
    await dialog.getByLabel("文件格式").selectOption("xlsx")
    const sheet = strFromU8(unzipSync(await download())["xl/worksheets/sheet1.xml"])
    assert.match(sheet, /Beta/)
    assert.doesNotMatch(sheet, /Alpha|Gamma|done|status/)
    assert.deepEqual(requests.at(-1).selected, [{ index: 1, values: ["Beta"] }])
    assert.ok(await second.isChecked())
    await filtered(page, endpoint, open, scope, csv, dialog)
    assert.deepEqual(downloads, ["记录表.csv", "记录表.csv", "记录表.xlsx", "记录表.csv"])
    await button("版本历史").click()
    const history = page.getByRole("dialog", { name: "版本历史" })
    await history.getByRole("cell", { name: "Alpha" }).waitFor()
    assert.equal(await history.getByRole("button", { name: "导出数据" }).count(), 0)
    assert.deepEqual(errors, [])
}

async function filtered(page, endpoint, open, scope, csv, dialog) {
    await page.getByLabel("搜索范围").selectOption("status")
    const search = page.getByLabel("搜索表格")
    const release = Promise.withResolvers()
    await page.route(endpoint + "/query", async route => {
        if (route.request().headers()["x-shuriva-page-info"] === "1") await release.promise
        return route.continue()
    })
    try {
        await search.fill("new")
        await search.press("Enter")
        await page.locator('table[aria-busy="true"] tbody[inert]').waitFor()
        assert.ok(await page.getByRole("button", { name: "导出数据" }).isDisabled())
    } finally {
        release.resolve()
        await page.unrouteAll({ behavior: "wait" })
    }
    await page.getByRole("cell", { name: "Gamma" }).waitFor()
    await open()
    await scope.selectOption("all")
    assert.deepEqual(await csv(), [["name"], ["Alpha"], ["Gamma"]])
    assert.equal(await search.inputValue(), "new")
    const viewport = page.viewportSize()
    await page.setViewportSize({ width: 375, height: 630 })
    await open()
    assert.ok(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1))
    await cancelDownload(page, endpoint + "/export", dialog)
    await page.setViewportSize(viewport)
}
