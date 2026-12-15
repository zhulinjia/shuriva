import assert from "node:assert/strict"

export default async function chartWorkflow(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const initial = { from: "2025-01-01", to: "2025-01-07", unit: "day" }
    const saved = await page.request.post(origin + "/api/workspaces", {
        headers,
        data: {
            version: 2, title: "访问趋势",
            queries: [{
                id: "visitors", datasourceId: source.id, table: "visits", fields: ["period", "people"],
                filters: [{ field: "visible", operator: "eq", value: 1 }],
                timeBucket: { field: "visited_at", as: "period", unit: "day" }, groupBy: ["period"],
                aggregates: [{ fn: "countDistinct", field: "member", as: "people" }],
                orderBy: { field: "period", direction: "asc" }, limit: 200,
            }],
            components: [{
                id: "trend", type: "chart", chartType: "line", title: "访问人数", queryId: "visitors",
                xField: "period", yField: "people", time: { ...initial, range: "custom", fill: "gap" },
            }],
        },
    })
    assert.equal(saved.status(), 201, await saved.text())
    const { id, revision, document: original } = await saved.json()
    const workspace = origin + "/api/workspaces/" + id
    const endpoint = workspace + "/query"
    const errors = []
    const writes = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("request", (request) => {
        if (request.method() === "PUT" || request.url() === origin + "/api/assistant/turns") writes.push(request.url())
    })
    const chart = page.getByRole("region", { name: "访问人数", exact: true })
    const range = chart.getByLabel("时间范围", { exact: true })
    const unit = chart.getByLabel("时间粒度", { exact: true })
    const custom = chart.getByRole("button", { name: "自定义日期区间" })
    const from = page.getByLabel("开始日期", { exact: true })
    const to = page.getByLabel("结束日期", { exact: true })
    const apply = page.getByRole("button", { name: "应用区间", exact: true })
    const point = (period, people = 1) => ({ period, people })
    const daily = [point("2025-01-01"), point("2025-01-03"), point("2025-01-07")]
    const query = async (action, expected, rows) => {
        const [response] = await Promise.all([page.waitForResponse(endpoint), action()])
        assert.ok(response.ok(), await response.text())
        assert.deepEqual(response.request().postDataJSON(), { componentId: "trend", revision, params: { chart: expected } })
        assert.deepEqual((await response.json()).rows, rows)
        assert.doesNotMatch(await response.text(), /member-/)
    }

    await page.setViewportSize({ width: 1440, height: 900 })
    await page.clock.setFixedTime(new Date("2025-01-09T12:00:00"))
    await query(() => page.goto(origin + "/community?workspace=" + id), initial, daily)
    await chart.getByText(/缺少 4 个时段/).waitFor()
    assert.equal(await unit.inputValue(), "day")
    assert.equal(await range.inputValue(), "custom")
    // Three isolated observations. The four absent days must not become zeroes or be bridged by a line.
    const dots = chart.locator("circle.recharts-line-dot")
    await dots.nth(2).waitFor()
    assert.equal(await dots.count(), 3)
    const path = await chart.locator("path.recharts-line-curve").getAttribute("d")
    assert.equal(path.match(/M/g)?.length, 3)
    const [first, third, seventh] = await dots.evaluateAll((nodes) => nodes.map((dot) => Number(dot.getAttribute("cx"))))
    assert.ok(Math.abs((seventh - third) / (third - first) - 2) < 0.01, "Absent days must retain their horizontal slots")

    // COUNT(DISTINCT member) must run again at the requested grain. Adding daily counts would produce 3.
    await query(() => unit.selectOption("month"), { ...initial, unit: "month" }, [point("2025-01-01")])
    await dots.nth(1).waitFor({ state: "detached" })
    await dots.first().waitFor()
    await query(() => unit.selectOption("week"), { ...initial, unit: "week" }, [point("2024-12-30"), point("2025-01-06")])
    await query(() => unit.selectOption("hour"), { ...initial, unit: "hour" },
        [point("2025-01-01 00:00:00"), point("2025-01-03 12:00:00"), point("2025-01-07 23:00:00")])
    await dots.nth(2).waitFor()
    assert.equal(await dots.count(), 3, "Dense hourly curves must keep all three isolated observations")
    await query(() => unit.selectOption("day"), initial, daily)
    await custom.click()
    assert.equal(await from.inputValue(), initial.from)
    assert.equal(await to.inputValue(), initial.to)
    await from.fill("2025-01-08")
    await apply.click()
    assert.ok(await to.evaluate((input) => input.validity.rangeUnderflow))
    await from.fill("2025-01-07")
    await to.fill("2025-01-08")
    await query(() => apply.press("Enter"), { from: "2025-01-07", to: "2025-01-08", unit: "day" },
        [point("2025-01-07"), point("2025-01-08")])
    await query(() => range.selectOption("today"), { from: "2025-01-09", to: "2025-01-09", unit: "day" }, [])
    await chart.getByText("没有符合条件的数据。").waitFor()
    await query(() => range.selectOption("last7"), { from: "2025-01-03", to: "2025-01-09", unit: "day" },
        [point("2025-01-03"), point("2025-01-07"), point("2025-01-08")])
    await chart.getByText(/包含今天/).waitFor()
    // Chrome sends a click to the native select after committing an option.
    // selectOption() alone skips that click, which previously dismissed the newly opened calendar.
    async function openCustomRange() {
        await range.click()
        await page.keyboard.press("End")
        await page.keyboard.press("Enter")
        await from.click({ timeout: 3000 })
        assert.equal(await custom.getAttribute("aria-expanded"), "true")
    }
    await openCustomRange()
    await chart.getByText(/包含今天/).click()
    await apply.waitFor({ state: "hidden" })
    assert.equal(await range.inputValue(), "last7")
    await openCustomRange()
    await from.fill("2025-01-03")
    await to.fill("2025-01-07")
    await query(() => apply.click(), { from: "2025-01-03", to: "2025-01-07", unit: "day" },
        [point("2025-01-03"), point("2025-01-07")])
    await apply.waitFor({ state: "hidden" })
    assert.equal(await range.inputValue(), "custom")
    await query(() => range.selectOption("all"), { unit: "day" }, [point("2024-12-31"), ...daily, point("2025-01-08")])
    await query(() => unit.selectOption("month"), { unit: "month" }, [point("2024-12-01"), point("2025-01-01", 2)])
    await query(() => unit.selectOption("quarter"), { unit: "quarter" }, [point("2024-10-01"), point("2025-01-01", 2)])
    await query(() => unit.selectOption("year"), { unit: "year" }, [point("2024-01-01"), point("2025-01-01", 2)])

    const request = { componentId: "trend", revision, params: { chart: initial } }
    const guest = await page.context().browser().newContext()
    try {
        const denied = await guest.request.post(endpoint, { headers, data: request })
        assert.equal(denied.status(), 401)
        assert.equal((await denied.json()).rows, undefined)
    } finally {
        await guest.close()
    }
    const invalid = await page.request.post(endpoint, {
        headers, data: { ...request, params: { chart: { ...initial, field: "member" } } },
    })
    assert.equal(invalid.status(), 400)
    assert.equal((await invalid.json()).rows, undefined)

    await page.setViewportSize({ width: 375, height: 740 })
    await query(() => page.reload(), initial, daily)
    await chart.getByText(/缺少 4 个时段/).waitFor()
    await dots.nth(2).waitFor()
    await page.waitForFunction(() => document.documentElement.scrollWidth <= window.innerWidth)
    await custom.click()
    await apply.waitFor()
    for (const control of [unit, range, custom, from, to, apply]) {
        const bounds = await control.boundingBox()
        assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 375, "Time controls should fit the narrow viewport")
    }
    await page.keyboard.press("Escape")
    await apply.waitFor({ state: "hidden" })
    const after = await (await page.request.get(workspace)).json()
    assert.equal(after.revision, revision)
    assert.deepEqual(after.document, original)
    const info = await (await page.request.get(origin + "/test-info")).json()
    assert.equal(info.generationRequests, 0)
    assert.equal(info.unexpectedRequests, 0)
    assert.deepEqual(writes, [])
    assert.deepEqual(errors, [])
}
