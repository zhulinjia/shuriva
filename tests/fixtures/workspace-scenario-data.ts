import { join } from "node:path"
import Database from "better-sqlite3"

function createDatabase(path: string, statements: string) {
    const database = new Database(path)
    try {
        database.exec(statements)
    } finally {
        database.close()
    }
}

export function createWorkspaceScenarioData(directory: string) {
    const ordersPath = join(directory, "workspace-sales.sqlite")
    const servicesPath = join(directory, "workspace-services.sqlite")
    createDatabase(
        ordersPath,
        `CREATE TABLE sales_orders (
            order_key INTEGER PRIMARY KEY,
            reference_code TEXT NOT NULL UNIQUE,
            fulfillment_state TEXT NOT NULL,
            gross_total DECIMAL(10, 2) NOT NULL,
            placed_day DATE NOT NULL,
            warehouse_note TEXT NOT NULL
        );
        INSERT INTO sales_orders VALUES
            (100, 'SO-001', 'open', 9.99, '2026-05-31', 'internal-example'),
            (9007199254740993, 'SO-002', 'open', 10.50, '2026-06-01', 'internal-example'),
            (9007199254740995, 'SO-0020', 'paid', 19.50, '2026-06-02', 'internal-example'),
            (200, 'SO-004', 'archived', 15.50, '2026-06-02', 'internal-example'),
            (300, 'SO-005', 'open', 25.00, '2026-06-03', 'internal-example');`,
    )
    createDatabase(
        servicesPath,
        `CREATE TABLE member_cards (card_no TEXT PRIMARY KEY NOT NULL, nickname TEXT NOT NULL, membership_band TEXT NOT NULL);
        INSERT INTO member_cards VALUES ('0012', '样例甲', 'gold'), ('012', '样例乙', 'silver'), ('0013', '样例丙', 'gold'), ('', '样例丁', 'trial');
        CREATE TABLE subscriptions (subscription_code TEXT PRIMARY KEY NOT NULL, expires_on DATE NOT NULL);
        INSERT INTO subscriptions VALUES ('SUB-0', '2026-05-31'), ('SUB-1', '2026-06-01'), ('SUB-2', '2026-06-02'), ('SUB-3', '2026-06-03');
        CREATE TABLE inventory (sku_code TEXT PRIMARY KEY NOT NULL, label TEXT NOT NULL, stock_count INTEGER NOT NULL);
        INSERT INTO inventory VALUES ('SKU-0', '样品甲', 0), ('SKU-1', '样品乙', 9), ('SKU-2', '样品丙', 10), ('SKU-3', '样品丁', 20);
        CREATE TABLE composite_records (group_key TEXT NOT NULL, local_key INTEGER NOT NULL, PRIMARY KEY (group_key, local_key));
        INSERT INTO composite_records VALUES ('test', 1), ('other', 1);`,
    )
    return { ordersPath, servicesPath }
}
