import { Worker } from "node:worker_threads"
import { statSync } from "node:fs"
import type { ResultSetHeader, RowDataPacket } from "mysql2"
import type { Datasource } from "../contracts.js"
import { createMysqlPool } from "../adapters/mysql.js"
import { createPostgresPool } from "../adapters/postgresql.js"
import { resolveDatasourcePath } from "../adapters/sqlite.js"
import { ServiceError } from "../../errors.js"
import { checkSizes, snapshot, type Snapshot, type WritePlan } from "./write-plan.js"
import { sqlDialect } from "../dialects/sql.js"

type Request = { plan: WritePlan; visible: string[]; approval?: { count: number; digest: string } }
type Check = () => void

function conflict(): never {
    throw new ServiceError("conflict", "记录、授权范围或数据库约束已变化，未写入。请重新预览。")
}

function sqlite(path: string, request: Request, check: Check) {
    const entry = new URL(import.meta.url.endsWith(".ts") ? "./write-worker.ts" : "./write-worker.js", import.meta.url)
    return new Promise<Snapshot>((resolve, reject) => {
        const worker = new Worker(entry, { workerData: { ...request, path } })
        const timer = setTimeout(() => { void worker.terminate() }, 7500)
        worker.on("message", (message: { check?: boolean; result?: Snapshot; refused?: boolean }) => {
            if (message.check) {
                try { check(); worker.postMessage(true) } catch { worker.postMessage(false) }
            } else if (message.result) resolve(message.result)
            else if (message.refused) reject(new ServiceError("conflict", "记录或授权已变化、行数超限，或表存在触发器、级联等约束。未写入。"))
        })
        worker.once("error", reject)
        worker.once("exit", () => {
            clearTimeout(timer)
            reject(new Error("SQLite stopped without a receipt"))
        })
    })
}

async function postgres(source: Extract<Datasource, { engine: "postgresql" }>, { plan, visible, approval }: Request, check: Check) {
    const pool = createPostgresPool(source)
    try {
        const db = await pool.connect()
        try {
            await db.query(approval ? "BEGIN ISOLATION LEVEL SERIALIZABLE" : "BEGIN READ ONLY")
            await db.query("SET LOCAL search_path = pg_catalog")
            const { quote, qualifier } = sqlDialect(source)
            const lock = approval ? "ROW EXCLUSIVE" : "ACCESS SHARE"
            await db.query("LOCK TABLE ONLY " + qualifier + quote(plan.table) + " IN " + lock + " MODE")
            for (const type of [1114, 1184, 114, 3802]) db.setTypeParser(type, raw => raw)
            // RLS may apply different predicates to SELECT and the mutation.
            // Equal counts alone cannot prove the preview and write have the same target.
            const meta = await db.query(`SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
                WHERE n.nspname=$1 AND c.relname=$2 AND c.relkind='r' AND NOT c.relhassubclass AND NOT c.relhasrules
                AND NOT c.relrowsecurity
                AND NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid=c.oid AND NOT t.tgisinternal)
                AND NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attgenerated<>'')
                AND NOT EXISTS (
                    SELECT 1 FROM pg_depend dep
                    WHERE dep.refclassid IN ('pg_proc'::regclass, 'pg_operator'::regclass)
                    AND (
                        ($3 AND dep.classid='pg_attrdef'::regclass AND dep.objid IN
                            (SELECT d.oid FROM pg_attrdef d WHERE d.adrelid=c.oid))
                        OR (dep.classid='pg_constraint'::regclass AND dep.objid IN
                            (SELECT k.oid FROM pg_constraint k WHERE k.conrelid=c.oid))
                        OR (dep.classid='pg_class'::regclass AND dep.objid IN
                            (SELECT i.indexrelid FROM pg_index i WHERE i.indrelid=c.oid))
                    )
                )
                AND NOT EXISTS (SELECT 1 FROM pg_constraint fk WHERE fk.confrelid=c.oid
                    AND (fk.confdeltype IN ('c','n','d') OR fk.confupdtype IN ('c','n','d')))`,
            [source.config.schema, plan.table, plan.operation === "insert"])
            if (!meta.rowCount) conflict()
            const read = plan.select
            if (plan.sizeCheck) checkSizes((await db.query(plan.sizeCheck.sql, plan.sizeCheck.parameters)).rows)
            const rows = read ? (await db.query(read.sql + (approval ? " FOR UPDATE" : ""), read.parameters)).rows : []
            const current = snapshot(rows, plan, visible)
            if (approval) {
                if (approval.digest !== current.digest) conflict()
                check()
                const result = await db.query(plan.change.sql, plan.change.parameters)
                if (result.rowCount !== approval.count) conflict()
                check()
                await db.query("COMMIT")
            } else await db.query("ROLLBACK")
            return current
        } finally {
            db.release(true)
        }
    } finally { await pool.end() }
}

async function mysql(source: Extract<Datasource, { engine: "mysql" }>, { plan, visible, approval }: Request, check: Check) {
    const pool = createMysqlPool(source, true)
    try {
        const db = await pool.getConnection()
        const timer = setTimeout(() => db.destroy(), 8000)
        try {
            await db.query("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE")
            await db.query(approval ? "START TRANSACTION" : "START TRANSACTION READ ONLY")
            const read = plan.select
            // Acquire a metadata lock before checking the storage engine of even an insert target.
            if (!read) await db.query("SELECT 1 FROM `" + plan.table.replaceAll("`", "``") + "` LIMIT 0")
            if (plan.sizeCheck) checkSizes((await db.execute<RowDataPacket[]>(plan.sizeCheck.sql, plan.sizeCheck.parameters))[0])
            const rows = read ? (await db.execute<RowDataPacket[]>(read.sql + (approval ? " FOR UPDATE" : ""), read.parameters))[0] : []
            // Absence of visible triggers is meaningful only with metadata visibility on this exact table.
            const [grants] = await db.execute<RowDataPacket[]>(`SELECT 1 FROM information_schema.table_privileges p
                WHERE p.table_schema=DATABASE() AND p.table_name=? AND p.privilege_type='TRIGGER'
                AND p.grantee=CONCAT(QUOTE(SUBSTRING_INDEX(CURRENT_USER(),'@',1)), '@', QUOTE(SUBSTRING_INDEX(CURRENT_USER(),'@',-1)))`, [plan.table])
            if (!grants.length) conflict()
            if (read) {
                if (![source.config.database, plan.table].every(n => /^[a-zA-Z0-9_]+$/.test(n))) conflict()
                const [cascades] = await db.execute<RowDataPacket[]>(`SELECT 1 FROM information_schema.innodb_foreign
                    WHERE ref_name=CONCAT(DATABASE(), '/', ?) AND (type & 15) <> 0 LIMIT 1`, [plan.table])
                if (cascades.length) conflict()
            }
            const [meta] = await db.execute<RowDataPacket[]>(`SELECT 1 FROM information_schema.tables t
                WHERE t.table_schema=DATABASE() AND t.table_name=? AND t.engine='InnoDB'
                AND NOT EXISTS (SELECT 1 FROM information_schema.triggers r WHERE r.event_object_schema=DATABASE() AND r.event_object_table=t.table_name)
                AND NOT EXISTS (SELECT 1 FROM information_schema.columns c WHERE c.table_schema=DATABASE() AND c.table_name=t.table_name
                    AND (c.generation_expression<>'' OR c.extra LIKE '%on update%'))
                AND NOT EXISTS (SELECT 1 FROM information_schema.referential_constraints f WHERE f.unique_constraint_schema=DATABASE()
                    AND f.referenced_table_name=t.table_name AND (f.delete_rule IN ('CASCADE','SET NULL','SET DEFAULT')
                    OR f.update_rule IN ('CASCADE','SET NULL','SET DEFAULT')))`, [plan.table])
            if (meta.length !== 1) conflict()
            const current = snapshot(rows, plan, visible)
            if (approval) {
                if (approval.digest !== current.digest) conflict()
                check()
                const [result] = await db.execute<ResultSetHeader>(plan.change.sql, plan.change.parameters)
                if (result.affectedRows !== approval.count || result.warningStatus) conflict()
                check()
                await db.commit()
            } else await db.rollback()
            return current
        } finally {
            clearTimeout(timer)
            db.destroy()
        }
    } finally { await pool.end() }
}

export function writeIdentity(source: Datasource, dataDir: string) {
    if (source.engine !== "sqlite") return source.config
    const path = resolveDatasourcePath(source, { dataDir })
    const { dev, ino } = statSync(path, { bigint: true })
    return [path, String(dev), String(ino)]
}

export function runMutation(source: Datasource, dataDir: string, request: Request, check: Check) {
    check()
    switch (source.engine) {
        case "sqlite": return sqlite(resolveDatasourcePath(source, { dataDir }), request, check)
        case "postgresql": return postgres(source, request, check)
        case "mysql": return mysql(source, request, check)
        case "file": return conflict()
    }
}
