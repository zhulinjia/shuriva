// The browser integration test's only upstream API. This runs inside the disposable fixture, on loopback.
export function browserApiResponse(url: string, body: string) {
    const { pathname, searchParams } = new URL(url, "http://localhost")
    if (pathname === "/fixture-api/graphql") {
        if (!body.includes("item") || !body.includes("quantity")) return
        return { data: { item: { quantity: 706, name: null } }, errors: [{ message: "upstream-private", path: ["item", "name"] }] }
    }
    if (pathname === "/fixture-api/single") return { items: [{ name: "商品", quantity: 43 }] }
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
    purpose?: string; instruction: string; sources: { id: string }[]; results: { tool: string; ref: string }[]
}) {
    const call = (tool: string, args: unknown) => ({ kind: "call", tool, args })
    if (context.purpose === "edit_plan") {
        return call("plan_workspace", { actions: [context.instruction === "给接口表添加中文列名"
            ? { kind: "update", targetId: "list", aspect: "columns" }
            : { kind: "rename", targetId: "list", title: "接口清单" }] })
    }
    const latest = context.results.at(-1)
    if (latest?.tool === "propose_workspace") return { kind: "finish", blocks: [{ kind: "draft", ref: latest.ref }] }
    if (context.instruction === "给接口表添加中文列名") {
        if (!latest) return call("describe_workspace", {})
        return call("propose_workspace", { mode: "operations", presentation: "live", candidate: { operations: [{
            type: "table.columns", componentId: "list", columns: [{ field: "name", label: "品名" }, { field: "quantity", label: "数量" }],
        }] } })
    }
    const sourceId = context.sources[0]?.id
    if (context.instruction === "创建只含发布通知按钮的操作页") {
        if (!latest) return call("list_api_actions", { sourceId })
        return call("propose_workspace", { mode: "create", presentation: "live", candidate: {
            version: 2, title: "通知发布", queries: [], components: [],
            apiActions: [{ id: "publishNotice", operationId: "publish", datasourceId: sourceId }],
        } })
    }
    const graph = context.instruction === "把 GraphQL 单件放到一张表"
    const tableName = graph ? "item" : "catalog"
    if (!latest) return call("describe_dataset", { sourceId, tableName })
    const fields = ["name", "quantity"]
    if (graph) {
        return call("propose_workspace", { mode: "create", presentation: "live", candidate: {
            version: 2, title: "单件接口", queries: [{ id: "items", datasourceId: sourceId, table: tableName, fields }],
            components: [{ id: "list", type: "table", queryId: "items", title: "单件列表" }],
        } })
    }
    return call("query_dataset", { sourceId, tableName, mode: "rows", fields, title: "接口列表" })
}
