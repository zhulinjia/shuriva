import type Database from "better-sqlite3"
import type { WorkspaceDocument } from "../../src/shared/workspace-schema.js"

export function seedStoreOrders(db: Database.Database) {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'store_orders'").get()) return
    db.transaction(() => {
        db.exec("CREATE TABLE store_orders (id INTEGER PRIMARY KEY, store TEXT, status TEXT)")
        const insert = db.prepare("INSERT INTO store_orders (store, status) VALUES (?, ?)")
        for (const [store, unpaid] of [["江北", 21], ["江南", 20]] as const) {
            for (let i = 0; i < 26; i++) insert.run(store, i < unpaid ? "待付款" : "已付款")
        }
    })()
}

export function storeOrderWorkspace(datasourceId: string): WorkspaceDocument {
    const filtersFrom = { tableId: "orders-list", controlIds: ["store"] }
    return {
        version: 2,
        title: "门店订单看板",
        description: "",
        queries: [{
            id: "orders", datasourceId, table: "store_orders", fields: ["id", "store", "status"],
            filters: [], orderBy: { field: "id", direction: "asc" }, limit: 20, offset: 0,
        }],
        components: [
            { type: "count", id: "total", title: "订单总数", queryId: "orders", filtersFrom },
            {
                type: "count", id: "alert", title: "订单量告警", queryId: "orders", filtersFrom,
                display: { type: "threshold-alert", props: { threshold: 10 } },
            },
            {
                type: "table", id: "orders-list", title: "订单明细", queryId: "orders",
                controls: [{ id: "store", label: "门店", field: "store", operator: "eq", valueType: "text", defaultValue: "江北" }],
            },
        ],
    }
}
