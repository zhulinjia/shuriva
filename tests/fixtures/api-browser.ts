// The browser integration test's only upstream API. This runs inside the disposable fixture, on loopback.
export function browserApiResponse(url: string, body: string) {
    const { pathname, searchParams } = new URL(url, "http://localhost")
    if (pathname === "/fixture-api/comparison" && searchParams.get("channel") === "online") {
        return { items: [
            { placed: "2025-05-02 10:15:00", amount: 10 },
            { placed: "2026-05-01 10:15:00", amount: 20 },
            { placed: "2026-05-02 10:15:00", amount: 30 },
        ] }
    }
    if (pathname === "/fixture-api/dates") {
        const day = new Intl.DateTimeFormat("sv-SE").format(new Date())
        return { items: [
            { name: "Earlier", day: "2001-01-01", placed: "2001-01-01 03:00:00" },
            { name: "Current", day, placed: day + "T22:30:00" },
        ] }
    }
    if (pathname === "/fixture-api/graphql") {
        if (!body.includes("item") || !body.includes("quantity")) return
        return { data: { item: { quantity: 706, name: null } }, errors: [{ message: "upstream-private", path: ["item", "name"] }] }
    }
    if (pathname === "/fixture-api/groups" && searchParams.get("category") === "daily") return { items: [
        { name: "Alpha", state: "Open", amount: 10 }, { name: "Beta", state: "Open", amount: 20 },
        { name: "Gamma", state: "Closed", amount: 40 },
    ] }
    if (pathname === "/fixture-api/single") return { items: [
        { name: "商品", quantity: 43 }, { name: "材料", quantity: 12 }, { name: "零件", quantity: 2 },
    ] }
    if (pathname === "/fixture-api/assistant" && searchParams.get("category") === "private-value") {
        return { items: [{ name: "row-only", quantity: 34, secretCode: "hidden" }] }
    }
    if (pathname === "/fixture-api/list") {
        if (searchParams.get("size") !== "2" || searchParams.get("category") !== "daily") return
        const page = searchParams.get("page")
        const direction = searchParams.get("order") === "quantity" && searchParams.get("direction") === "asc"
        const rows = [{ name: "甲", quantity: 3 }, { name: "乙", quantity: 1 }, { name: "丙", quantity: 2 }]
        if (direction) rows.sort((a, b) => a.quantity - b.quantity)
        return { items: page === "1" ? rows.slice(0, 2) : rows.slice(2), total: rows.length }
    }
    if (pathname === "/fixture-api/cursor") {
        const next = "private-cursor"
        const after = searchParams.get("after")
        if (after && after !== next) return
        return { items: [{ name: after ? "第二段" : "第一段", quantity: 4 }], next: after ? null : next }
    }
}

// Deterministic provider for local integration. Neither implementation nor test expects a live model.
export function browserApiStep(context: {
    surface: "edit" | "create"; instruction: string; sources: { id: string }[]; results: { tool: string; ref: string }[]
}) {
    const call = (tool: string, args: unknown) => ({ kind: "call", tool, args })
    const latest = context.results.at(-1)
    if (latest?.tool === "propose_workspace") return { kind: "finish", blocks: [{ kind: "draft", ref: latest.ref }] }
    if (context.instruction === "给接口表添加中文列名") {
        if (!latest) return call("describe_workspace", {})
        return call("propose_workspace", { operations: [{
            type: "component.update", componentId: "list", changes: { columns: [{ field: "name", label: "品名" }, { field: "quantity", label: "数量" }] },
        }] })
    }
    if (context.surface === "edit") return call("propose_workspace", { operations: [{
        type: "component.update", componentId: "list", changes: { title: "接口清单" },
    }] })
    const sourceId = context.sources[0]?.id
    if (context.instruction === "创建只含发布通知按钮的操作页") {
        if (!latest) return call("list_api_actions", { sourceId })
        return call("propose_workspace", { create: {
            title: "通知发布", queries: [], components: [],
            apiActions: [{ id: "publishNotice", operationId: "publish", datasourceId: sourceId }],
        } })
    }
    const graph = context.instruction === "把 GraphQL 单件放到一张表"
    const tableName = graph ? "item" : "catalog"
    if (!latest) return call("describe_dataset", { sourceId, tableName })
    return call("propose_workspace", { create: {
        title: graph ? "单件接口" : "接口列表",
        queries: [{ id: "items", datasourceId: sourceId, sql: "SELECT name, quantity FROM " + tableName }],
        components: [{ id: "list", type: "table", queryId: "items", title: graph ? "单件列表" : "接口列表" }],
    } })
}
