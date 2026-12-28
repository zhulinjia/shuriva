import { isIP } from "node:net"
import { ServiceError } from "../../errors.js"
import mysql from "mysql2"
import { promisify } from "node:util"
import { withReadTransaction } from "./connection.js"
import { ResultBuffer } from "../result-rows.js"
import type { RowDataPacket } from "mysql2"
import type { Pool } from "mysql2/promise"
import type { SchemaRead } from "../../../shared/schemas/datasource-metadata.js"
import type { CompiledQuery, Datasource, PreparedRead, QueryRow } from "../contracts.js"
import { addWarning, applyKeys, groupColumns, MAX_COLUMNS, MAX_KEYS } from "../metadata.js"
import type { ColumnRow, KeyRow } from "../metadata.js"

type MysqlDatasource = Extract<Datasource, { engine: "mysql" }>

const fieldDetails = `c.data_type AS data_type,
          c.numeric_precision AS numeric_precision, c.numeric_scale AS numeric_scale,
          c.character_maximum_length AS max_length,
          (c.data_type IN ('tinyint','smallint','mediumint','int','bigint','decimal') AND c.column_type LIKE '% unsigned%') AS is_unsigned,
          CASE WHEN c.data_type = 'enum' AND CHAR_LENGTH(c.column_type) <= 4096 THEN c.column_type END AS enum_labels`

export function createMysqlPool(source: MysqlDatasource, snapshot = false) {
    const { host, port, database, user, password, ssl } = source.config
    // mysql2 does not reliably pass IP literals to its TLS identity check.
    if (ssl && isIP(host)) throw new Error("MySQL TLS requires a DNS hostname")
    return mysql.createPool({
        connectionLimit: 4,
        maxIdle: 2,
        idleTimeout: 30_000,
        queueLimit: 16,
        dateStrings: snapshot ? true : ["DATE"],
        jsonStrings: snapshot,
        host,
        port,
        database,
        user,
        password,
        ssl: ssl ? { rejectUnauthorized: true, verifyIdentity: true, minVersion: "TLSv1.2" } : undefined,
        connectTimeout: 5000,
        multipleStatements: false,
        supportBigNumbers: true,
    }).promise()
}

function withConnection<T>(pool: Pool, signal: AbortSignal | undefined, operation: (connection: mysql.PoolConnection) => Promise<T>) {
    // The callback driver exposes streaming rows on the leased connection.
    const driver = pool.pool
    return withReadTransaction(
        promisify(driver.getConnection.bind(driver)),
        (c) => c.promise().query("START TRANSACTION READ ONLY"),
        (c) => c.promise().rollback(),
        (c, broken) => (broken ? c.destroy() : c.release()),
        operation,
        signal,
    )
}

export async function describeMysql(source: MysqlDatasource, pool?: Pool, detailed = true, signal?: AbortSignal): Promise<SchemaRead> {
    if (!pool) {
        const temporary = createMysqlPool(source)
        try { return await describeMysql(source, temporary, detailed, signal) } finally { await temporary.end() }
    }
    return withConnection(pool, signal, async (lease) => {
        const connection = lease.promise()
        const basic = async () => {
            const [rows] = await connection.execute<(ColumnRow & RowDataPacket)[]>(
                {
                    sql: `SELECT c.table_name AS table_name, c.column_name AS column_name, ${fieldDetails},
          (COALESCE(c.generation_expression, '') <> '') AS is_generated,
          t.table_type AS table_type FROM information_schema.columns c
          LEFT JOIN information_schema.tables t ON t.table_schema=c.table_schema AND t.table_name=c.table_name
          WHERE c.table_schema = ? ORDER BY c.table_name, c.ordinal_position LIMIT ${MAX_COLUMNS + 1}`,
                    timeout: 7000,
                },
                [source.config.database],
            )
            return groupColumns(rows)
        }
        if (!detailed) return basic()
        await connection.query("SAVEPOINT metadata_details")
        try {
            const [columns] = await connection.execute<(ColumnRow & RowDataPacket)[]>(
                {
                    sql: `SELECT c.table_name AS table_name, c.column_name AS column_name, ${fieldDetails},
          c.is_nullable AS is_nullable, t.table_type AS table_type,
          (c.column_default IS NOT NULL) AS has_default, (COALESCE(c.generation_expression, '') <> '') AS is_generated,
          EXISTS(SELECT 1 FROM information_schema.statistics s WHERE s.table_schema=c.table_schema
              AND s.table_name=c.table_name AND s.column_name=c.column_name) AS is_indexed,
          EXISTS(SELECT 1 FROM information_schema.statistics s WHERE s.table_schema=c.table_schema
              AND s.table_name=c.table_name AND s.column_name=c.column_name AND s.non_unique=0
              AND s.sub_part IS NULL AND NOT EXISTS(SELECT 1 FROM information_schema.statistics p
                WHERE p.table_schema=s.table_schema AND p.table_name=s.table_name AND p.index_name=s.index_name
                AND p.seq_in_index>1)) AS is_unique,
          CASE WHEN t.table_type = 'VIEW' THEN NULL ELSE LEFT(t.table_comment, 1501) END AS table_comment,
          LEFT(c.column_comment, 1501) AS column_comment
          FROM information_schema.columns c
          LEFT JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
          WHERE c.table_schema = ? ORDER BY c.table_name, c.ordinal_position LIMIT ${MAX_COLUMNS + 1}`,
                    timeout: 7000,
                },
                [source.config.database],
            )
            const [keys] = await connection.execute<(KeyRow & RowDataPacket)[]>(
                {
                    sql: `SELECT table_name AS table_name, column_name AS column_name, constraint_name AS constraint_name,
          CASE WHEN constraint_name = 'PRIMARY' THEN 'PRIMARY KEY' ELSE 'FOREIGN KEY' END AS constraint_type,
          ordinal_position AS ordinal_position, referenced_table_schema AS referenced_table_schema,
          referenced_table_name AS referenced_table_name, referenced_column_name AS referenced_column_name
          FROM information_schema.key_column_usage
          WHERE table_schema = ? AND (constraint_name = 'PRIMARY' OR referenced_table_name IS NOT NULL)
          ORDER BY table_name, constraint_name, ordinal_position LIMIT ${MAX_KEYS + 1}`,
                    timeout: 7000,
                },
                [source.config.database],
            )
            const schema = groupColumns(columns)
            applyKeys(schema, keys, source.config.database)
            return schema
        } catch {
            await connection.query("ROLLBACK TO SAVEPOINT metadata_details")
            const schema = await basic()
            addWarning(schema.warnings, "details_unavailable", "无法读取完整的主键、关系或数据库注释，仅显示基础字段。")
            return schema
        }
    })
}

export function prepareMysql(pool: Pool, query: CompiledQuery, signal?: AbortSignal): Promise<PreparedRead> {
    return withConnection(pool, signal, connection => new Promise<PreparedRead>((resolve, reject) => {
        connection.prepare(query.sql, (error, statement) => {
            if (error) return reject(error)
            try {
                // mysql2's callback statement exposes the server descriptors at runtime.
                if (!("columns" in statement) || !Array.isArray(statement.columns) ||
                    !("parameters" in statement) || !Array.isArray(statement.parameters)) {
                    throw new ServiceError("unavailable", "当前 MySQL 驱动未返回预编译结果描述。")
                }
                const columns = statement.columns.map((field: mysql.FieldPacket) => ({
                    name: field.name, type: field.columnType == null ? undefined : String(field.columnType),
                }))
                // In this driver prepare also populates the connection's statement cache.
                // unprepare evicts the entry and closes the same handle before rollback.
                connection.unprepare(query.sql)
                resolve({ columns, parameterCount: statement.parameters.length })
            } catch (err) {
                reject(err)
            }
        })
    }))
}

export function executeMysql(pool: Pool, query: CompiledQuery, signal?: AbortSignal): Promise<QueryRow[]> {
    return withConnection(pool, signal, async (connection) => {
        // MySQL time_zone is session scoped. Restore the pool default before
        // release. withReadTransaction destroys the lease on any failure.
        if (query.calendarZone) {
            const zone = query.calendarZone === "UTC" ? "+00:00" : query.calendarZone
            try {
                await connection.promise().execute("SET SESSION time_zone = ?", [zone])
            } catch (error) {
                if (error instanceof Error && "code" in error && error.code === "ER_UNKNOWN_TIME_ZONE") {
                    throw new ServiceError("unavailable", "MySQL 未识别服务端时区，请加载数据库时区表后重试。", "mysql_time_zone_unavailable")
                }
                throw error
            }
        }
        const buffer = new ResultBuffer(query.resultBudget)
        const statement = connection.execute<RowDataPacket[]>({ sql: query.sql, timeout: 7000 }, query.parameters)
        const stream = statement.stream({ highWaterMark: 1 })
        for await (const row of stream) buffer.append(row as QueryRow)
        if (query.calendarZone) await connection.promise().query("SET SESSION time_zone = DEFAULT")
        return buffer.rows
    })
}
