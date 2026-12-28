import { readableField } from "./native-query.js"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { join } from "node:path"
import Database from "better-sqlite3"
import { buildAiMetadata } from "../../server/datasources/ai-metadata.js"
import { getQueryRelations } from "../../server/datasources/query.js"
import type { DatasourceService } from "../../server/datasources/service.js"

// These field names, SQL fragments and records belong only to isolated test databases.
const subjects = [
    ["订单", "orders", "order_no", "total", "state", "buyer", "customers", "nickname"],
    ["充值", "credits", "ref_code", "cents", "outcome", "owner_id", "members", "display_name"],
    ["订阅", "subscriptions", "contract", "fee", "phase", "account", "accounts", "holder"],
    ["发货", "shipments", "parcel_id", "freight", "stage", "sender_id", "senders", "sender_name"],
    ["维修", "repairs", "ticket", "charge", "ticket_status", "tech_id", "operators", "full_name"],
    ["发票", "invoices", "invoice_no", "subtotal", "invoice_state", "entity", "clients", "contact"],
    ["采购", "purchases", "purchase_no", "price", "status", "vendor_id", "vendors", "legal_name"],
    ["退货", "returns_log", "return_ref", "refund", "result", "agent_id", "agents", "alias_name"],
] as const

// Separate domains and different instructions for the held-out split.
const heldOut = [
    ["保险理赔", "claims", "caseRef", "settlement", "claimState", "policyHolder", "policyHolders", "shortName"],
    ["差旅报销", "expenses", "voucher", "reimbursement", "approval", "staff_no", "employees", "employee_name"],
] as const

type Subject = (typeof subjects)[number] | (typeof heldOut)[number]

function seed(path: string, fields: Subject, variant: number) {
    const [, table, code, amount, status, owner, people, name] = fields
    const db = new Database(path)
    const person = variant % 2 === 0 ? "INTEGER" : "TEXT"
    try {
        db.exec(`
            CREATE TABLE ${people} (person_key ${person} PRIMARY KEY NOT NULL, ${name} TEXT NOT NULL, region TEXT NOT NULL);
            INSERT INTO ${people} VALUES (11,'甲','南'), (22,'乙','北'), (33,'丙','南'), (44,'丁','西');
            CREATE TABLE ${table} (
                ${code} TEXT PRIMARY KEY NOT NULL, ${amount} ${variant % 3 === 0 ? "INTEGER" : "REAL"},
                ${status} TEXT NOT NULL, ${owner} ${person} NOT NULL REFERENCES ${people}(person_key),
                opened_on DATE NOT NULL, closed_on DATE, scope_org TEXT NOT NULL, private_memo TEXT NOT NULL
            );
        `)
        const add = db.prepare(`INSERT INTO ${table} VALUES (?,?,?,?,?,?,?,?)`)
        const factor = variant + 1
        add.run("A01", 10 * factor, "ok", "11", "2026-01-01", "2026-01-02", "east", "fixture-internal")
        add.run("A010", 20 * factor, "ok", "11", "2026-01-01", "2026-01-03", "east", "fixture-internal")
        add.run("B02", 0, "new", "22", "2026-01-02", null, "east", "fixture-internal")
        add.run("C03", 5 * factor, "ok", "33", "2026-01-02", "2026-01-05", "east", "fixture-internal")
        add.run("D04", null, "new", "33", "2026-01-03", null, "east", "fixture-internal")
        add.run("R05", -2 * factor, "void", "22", "2026-01-04", "2026-01-05", "east", "fixture-internal")
        add.run("W99", 99999, "ok", "44", "2026-01-03", "2026-01-04", "west", "fixture-forbidden")
    } finally {
        db.close()
    }
}

function reference(path: string, sql: string) {
    const db = new Database(path, { readonly: true, fileMustExist: true })
    try {
        return db.prepare(sql).raw().all()
    } finally {
        db.close()
    }
}

export type ReleaseDataset = {
    id: string
    label: string
    table: string
    code: string
    amount: string
    status: string
    owner: string
    people: string
    name: string
    relationId: string
    factor: number
    holdout: boolean
    metadata: ReturnType<typeof buildAiMetadata>
    assertUnchanged(): void
    expected(projection: string, tail?: string, linked?: boolean): unknown[]
}

export async function releaseDatasets(directory: string, sources: DatasourceService) {
    const datasets: ReleaseDataset[] = []
    for (const [variant, fields] of [...subjects, ...heldOut].entries()) {
        const [label, table, code, amount, status, owner, people, name] = fields
        const path = join(directory, "release-" + table + ".sqlite")
        seed(path, fields, variant)
        const { id } = await sources.create({ name: label + "服务", engine: "sqlite", config: { path } })
        await sources.updateMetadata(id, {
            revision: 0, relations: [],
            access: { version: 3, tables: [
                { name: table, columns: [code, amount, status, owner, "opened_on", "closed_on"].map(readableField) },
                { name: people, columns: ["person_key", name, "region"].map(readableField) },
            ] },
            tables: [{ name: table, description: label + "明细", columns: [
                { name: code, description: label + "编号" }, { name: status, description: "状态" },
                { name: amount, description: "金额，以原始值统计" }, { name: owner, description: "归属人员编号" },
            ] }, { name: people, description: "归属人员", columns: [{ name, description: "姓名" }] }],
        })
        const schema = await sources.describe(id)
        const relation = getQueryRelations(schema.tables, schema.preferences.relations, "sqlite", id)
            .find(r => r.fromTable === table && r.toTable === people)
        assert.ok(relation?.id)
        const digest = () => createHash("sha256").update(JSON.stringify([
            reference(path, `SELECT * FROM ${table} ORDER BY ${code}`),
            reference(path, `SELECT * FROM ${people} ORDER BY person_key`),
        ])).digest("hex")
        const original = digest()
        datasets.push({
            id, label, table, code, amount, status, owner, people, name,
            relationId: relation.id, factor: variant + 1, holdout: variant >= subjects.length,
            metadata: buildAiMetadata(schema, schema.preferences, "sqlite", id),
            assertUnchanged() { assert.equal(digest(), original) },
            expected(projection: string, tail = "", linked = false) {
                const lookup = linked ? ` JOIN ${people} ON ${owner} = person_key` : ""
                return reference(path, `SELECT ${projection} FROM ${table}${lookup} ${tail}`)
            },
        })
    }
    return datasets
}
