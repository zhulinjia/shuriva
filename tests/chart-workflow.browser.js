import assert from "node:assert/strict"

export default async function chartWorkflow(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const fixed = (from, to) => ({ range: { type: "fixed", from, to }, unit: "day" })
    const initial = fixed("2025-01-01", "2025-01-07")
    const saved = await page.request.post(origin + "/api/workspaces", {
        headers,
        data: {
            version: 2, title: "访问趋势",
            queries: [{
                id: "visitors",
                datasourceId: source.id,
                table: "visits",
                fields: ["period", "people"],
                filters: [],
                limit: 200,
                operation: { id: "data.query", version: 2 },
                sql: "SELECT DATE(visited_at) AS period, COUNT(DISTINCT member) AS people FROM visits WHERE visible = :p0 GROUP BY DATE(visited_at) ORDER BY period ASC",
                parameters: {"p0":1},
                timeAxis: { field: "visited_at", as: "period", unit: "day" },
                annotations: { measures: [{ fn: "countDistinct", field: "member", as: "people" }], dimensions: ["period"] },
            }],
            components: [{
                id: "trend", type: "chart", chartType: "line", title: "访问人数", queryId: "visitors",
                xField: "period", yField: "people", time: { ...initial, fill: "gap" },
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
    assert.equal(await range.inputValue(), "fixed")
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
    assert.equal(await from.inputValue(), initial.range.from)
    assert.equal(await to.inputValue(), initial.range.to)
    await from.fill("2025-01-08")
    await apply.click()
    assert.ok(await to.evaluate((input) => input.validity.rangeUnderflow))
    await from.fill("2025-01-07")
    await to.fill("2025-01-08")
    await query(() => apply.press("Enter"), fixed("2025-01-07", "2025-01-08"),
        [point("2025-01-07"), point("2025-01-08")])
    await query(() => range.selectOption({ label: "今天" }), { range: { type: "calendar", unit: "day" }, unit: "day" }, [])
    await chart.getByText("没有符合条件的数据。").waitFor()
    await query(() => range.selectOption({ label: "最近 7 天" }), { range: { type: "rolling", unit: "day", count: 7 }, unit: "day" },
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
    assert.equal(await range.locator("option:checked").textContent(), "最近 7 天")
    await openCustomRange()
    await from.fill("2025-01-03")
    await to.fill("2025-01-07")
    await query(() => apply.click(), fixed("2025-01-03", "2025-01-07"),
        [point("2025-01-03"), point("2025-01-07")])
    await apply.waitFor({ state: "hidden" })
    assert.equal(await range.inputValue(), "fixed")
    await range.selectOption("rolling")
    await page.getByLabel("最近时长", { exact: true }).fill("48")
    await page.getByLabel("时长单位", { exact: true }).selectOption("hour")
    await query(() => apply.click(), { unit: "day", range: { type: "rolling", unit: "hour", count: 48 } },
        [point("2025-01-07"), point("2025-01-08")])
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

    // A model-generated rule outside the shortcut list survives an unrelated settings edit.
    const monthly = { type: "calendar", unit: "month", startDay: 10, endDay: 30 }
    const another = await page.request.post(origin + "/api/workspaces", {
        headers,
        data: { ...original, title: "每月区间", components: [{ ...original.components[0], time: { range: monthly } }] },
    })
    assert.equal(another.status(), 201, await another.text())
    const next = (await another.json()).id
    const target = origin + "/api/workspaces/" + next
    const [result] = await Promise.all([page.waitForResponse(target + "/query"), page.goto(origin + "/community?workspace=" + next)])
    const requested = result.request().postDataJSON().params.chart
    assert.deepEqual(requested, { range: monthly, targetPoints: 24 })
    assert.deepEqual((await result.json()).calendar, {
        from: "2025-01-10", to: "2025-01-30", today: "2025-01-09",
        unit: "day", anchor: new Date("2025-01-09T12:00:00").getTime(),
    })
    assert.equal(await unit.inputValue(), "auto")
    await chart.getByText(/2025-01-10 至 2025-01-30/).waitFor()
    const selected = await range.locator("option:checked").textContent()
    assert.match(selected, /本月.*10.*30/)
    await chart.getByRole("button", { name: "更多图表操作" }).click()
    await page.getByRole("button", { name: "图表设置", exact: true }).click()
    assert.equal(await page.getByLabel("默认时间范围", { exact: true }).locator("option:checked").textContent(), selected)
    await page.getByLabel("图表标题", { exact: true }).fill("访问人数区间")
    const [edited] = await Promise.all([
        page.waitForResponse(response => response.url() === target && response.request().method() === "PUT"),
        page.getByRole("button", { name: "应用设置", exact: true }).click(),
    ])
    assert.equal(edited.status(), 200, await edited.text())
    assert.deepEqual((await edited.json()).document.components[0].time, { range: monthly })
    assert.deepEqual(writes, [target])
    assert.deepEqual(errors, [])
}
