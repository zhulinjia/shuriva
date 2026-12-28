import { Pool, Query, type PoolClient } from "pg"
import { withReadTransaction } from "./connection.js"
import { ResultBuffer } from "../result-rows.js"
import { ServiceError } from "../../errors.js"
import type { SchemaRead } from "../../../shared/schemas/datasource-metadata.js"
import type { CompiledQuery, Datasource, PreparedRead, QueryRow } from "../contracts.js"
import { addWarning, applyKeys, groupColumns, MAX_COLUMNS, MAX_KEYS } from "../metadata.js"
import type { ColumnRow, KeyRow } from "../metadata.js"

type PostgresDatasource = Extract<Datasource, { engine: "postgresql" }>

const fieldDetails = `CASE WHEN et.typtype = 'e' THEN 'enum' ELSE c.data_type END AS data_type,
       c.numeric_precision, c.numeric_scale, c.character_maximum_length AS max_length,
       CASE WHEN et.typtype = 'e' THEN ARRAY(SELECT e.enumlabel::text FROM pg_catalog.pg_enum e
          WHERE e.enumtypid = et.oid ORDER BY e.enumsortorder LIMIT 65) END AS enum_labels`
const enumType = `LEFT JOIN pg_catalog.pg_namespace en ON c.data_type = 'USER-DEFINED' AND en.nspname = c.udt_schema
       LEFT JOIN pg_catalog.pg_type et ON et.typnamespace = en.oid AND et.typname = c.udt_name`

export function createPostgresPool(source: PostgresDatasource) {
    const { host, port, database, user, password, ssl } = source.config
    const pool = new Pool({
        max: 4,
        idleTimeoutMillis: 30_000,
        allowExitOnIdle: true,
        host,
        port,
        database,
        user,
        password,
        ssl: ssl ? { rejectUnauthorized: true } : false,
        connectionTimeoutMillis: 5000,
        statement_timeout: 5000,
    })
    pool.on("connect", client => {
        // DATE and TIMESTAMP WITHOUT TIME ZONE contain wall-clock fields.
        // A JS Date would attach the host zone and discard microseconds.
        for (const oid of [1082, 1114]) client.setTypeParser(oid, (text: string) => text)
    })
    // An idle connection error is handled by pg-pool removing that client.
    pool.on("error", () => {})
    return pool
}

function withConnection<T>(pool: Pool, signal: AbortSignal | undefined, operation: (client: PoolClient) => Promise<T>) {
    if (pool.waitingCount >= 16) throw new ServiceError("rate_limited", "数据源连接繁忙，请稍后重试。")
    return withReadTransaction(
        () => pool.connect(),
        (c) => c.query("BEGIN READ ONLY; SET LOCAL search_path = pg_catalog"),
        (c) => c.query("ROLLBACK"),
        (c, broken) => c.release(broken),
        operation,
        signal,
    )
}

export function describePostgres(source: PostgresDatasource, pool: Pool, detailed = true, signal?: AbortSignal): Promise<SchemaRead> {
    return withConnection(pool, signal, async (client) => {
        const basic = async () =>
            groupColumns(
                (
                    await client.query<ColumnRow>(
                        `SELECT c.table_name, c.column_name, ${fieldDetails}, t.table_type,
       (c.is_generated = 'ALWAYS') AS is_generated, EXISTS (SELECT 1 FROM pg_catalog.pg_class pc
           JOIN pg_catalog.pg_namespace pn ON pn.oid = pc.relnamespace WHERE pn.nspname = c.table_schema
           AND pc.relname = c.table_name AND pc.relkind = 'p') AS partitioned FROM information_schema.columns c
       ${enumType}
       LEFT JOIN information_schema.tables t ON t.table_schema=c.table_schema AND t.table_name=c.table_name
       WHERE c.table_schema = $1 ORDER BY c.table_name, c.ordinal_position LIMIT ${MAX_COLUMNS + 1}`,
                        [source.config.schema],
                    )
                ).rows,
            )
        if (!detailed) return basic()
        await client.query("SAVEPOINT metadata_details")
        try {
            const columns = await client.query<ColumnRow>(
                `SELECT c.table_name, c.column_name, ${fieldDetails}, c.is_nullable, t.table_type,
          (c.column_default IS NOT NULL) AS has_default, (c.is_generated = 'ALWAYS') AS is_generated,
          (pc.relkind = 'p') AS partitioned,
          EXISTS(SELECT 1 FROM pg_catalog.pg_index i WHERE i.indrelid=pc.oid AND i.indisvalid
              AND pa.attnum=ANY(i.indkey)) AS is_indexed,
          EXISTS(SELECT 1 FROM pg_catalog.pg_index i WHERE i.indrelid=pc.oid AND i.indisvalid
              AND i.indisunique AND i.indpred IS NULL AND i.indnkeyatts=1 AND i.indkey[0]=pa.attnum) AS is_unique,
          LEFT(pg_catalog.obj_description(pc.oid, 'pg_class'), 1501) AS table_comment,
          LEFT(pg_catalog.col_description(pc.oid, pa.attnum), 1501) AS column_comment
         FROM information_schema.columns c
         ${enumType}
         LEFT JOIN information_schema.tables t ON t.table_catalog = c.table_catalog AND t.table_schema = c.table_schema AND t.table_name = c.table_name
         LEFT JOIN pg_catalog.pg_namespace pn ON pn.nspname = c.table_schema
         LEFT JOIN pg_catalog.pg_class pc ON pc.relnamespace = pn.oid AND pc.relname = c.table_name
         LEFT JOIN pg_catalog.pg_attribute pa ON pa.attrelid = pc.oid AND pa.attname = c.column_name AND pa.attnum > 0
         WHERE c.table_schema = $1 ORDER BY c.table_name, c.ordinal_position LIMIT ${MAX_COLUMNS + 1}`,
                [source.config.schema],
            )
            const keys = await client.query<KeyRow>(
                `WITH visible AS (
          SELECT table_schema, table_name, column_name FROM information_schema.columns WHERE table_schema = $1
         )
         SELECT source.relname AS table_name, source_visible.column_name AS column_name, con.conname AS constraint_name,
          CASE WHEN con.contype = 'p' THEN 'PRIMARY KEY' ELSE 'FOREIGN KEY' END AS constraint_type,
          key_part.ordinality AS ordinal_position,
          CASE WHEN target_visible.column_name IS NOT NULL THEN target_ns.nspname END AS referenced_table_schema,
          CASE WHEN target_visible.column_name IS NOT NULL THEN target.relname END AS referenced_table_name,
          target_visible.column_name AS referenced_column_name
         FROM pg_catalog.pg_constraint con
         JOIN pg_catalog.pg_class source ON source.oid = con.conrelid
         JOIN pg_catalog.pg_namespace source_ns ON source_ns.oid = source.relnamespace
         JOIN (SELECT DISTINCT table_schema, table_name FROM visible) visible_table
           ON visible_table.table_schema = source_ns.nspname AND visible_table.table_name = source.relname
         JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS key_part(attnum, ordinality) ON true
         JOIN pg_catalog.pg_attribute source_column ON source_column.attrelid = source.oid AND source_column.attnum = key_part.attnum
         LEFT JOIN visible source_visible ON source_visible.table_schema = source_ns.nspname
           AND source_visible.table_name = source.relname AND source_visible.column_name = source_column.attname
         LEFT JOIN pg_catalog.pg_class target ON target.oid = con.confrelid
         LEFT JOIN pg_catalog.pg_namespace target_ns ON target_ns.oid = target.relnamespace
         LEFT JOIN pg_catalog.pg_attribute target_column ON target_column.attrelid = target.oid
           AND target_column.attnum = con.confkey[key_part.ordinality::integer]
         LEFT JOIN visible target_visible ON target_visible.table_schema = target_ns.nspname
           AND target_visible.table_name = target.relname AND target_visible.column_name = target_column.attname
         WHERE source_ns.nspname = $1 AND con.contype IN ('p', 'f')
         ORDER BY source.relname, con.conname, key_part.ordinality LIMIT ${MAX_KEYS + 1}`,
                [source.config.schema],
            )
            const schema = groupColumns(columns.rows)
            applyKeys(schema, keys.rows, source.config.schema)
            return schema
        } catch {
            await client.query("ROLLBACK TO SAVEPOINT metadata_details")
            const schema = await basic()
            addWarning(schema.warnings, "details_unavailable", "无法读取完整的主键、关系或数据库注释，仅显示基础字段。")
            return schema
        }
    })
}

// Use the driver's Submittable contract. The unnamed statement has no Bind, portal or Execute.
export function preparePostgres(pool: Pool, query: CompiledQuery, signal?: AbortSignal): Promise<PreparedRead> {
    return withConnection(pool, signal, client => new Promise<PreparedRead>((resolve, reject) => {
        const request = new Query(query.sql)
        let parameterCount: number | undefined
        request.submit = connection => {
            connection.once("parameterDescription", (description: { parameterCount: number }) => {
                parameterCount = description.parameterCount
            })
            connection.parse({ text: query.sql, name: "", types: [] }, true)
            connection.describe({ type: "S", name: "" }, true)
            connection.close({ type: "S", name: "" }, true)
            connection.sync()
        }
        request.on("error", reject)
        request.on("end", result => resolve({
            parameterCount, columns: result.fields.map(field => ({ name: field.name, type: String(field.dataTypeID) })),
        }))
        client.query(request)
    }))
}

export function executePostgres(pool: Pool, query: CompiledQuery, signal?: AbortSignal): Promise<QueryRow[]> {
    return withConnection(pool, signal, async (client) => {
        if (query.calendarZone) await client.query("SELECT set_config('TimeZone', $1, true)", [query.calendarZone])
        const buffer = new ResultBuffer(query.resultBudget)
        await new Promise<void>((resolve, reject) => {
            const statement = new Query<QueryRow>(query.sql, query.parameters)
            let failed = false
            statement.on("row", row => {
                if (failed) return
                try {
                    buffer.append(row)
                } catch (error) {
                    failed = true
                    reject(error)
                }
            })
            statement.on("error", reject)
            statement.on("end", () => resolve())
            client.query(statement)
        })
        return buffer.rows
    })
}
