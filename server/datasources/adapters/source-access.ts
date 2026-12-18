import { isDeepStrictEqual } from "node:util"
import type { SchemaRead } from "../../../shared/schemas/datasource-metadata.js"
import { ServiceError } from "../../errors.js"
import type { Storage } from "../../storage.js"
import type { CompiledQuery, Datasource, DatasourceAccess, QueryRow } from "../contracts.js"
import { createMysqlPool, describeMysql, executeMysql } from "./mysql.js"
import { createPostgresPool, describePostgres, executePostgres } from "./postgresql.js"
import { describeSqlite, executeSqlite } from "./sqlite.js"
import { SqliteQueue } from "./sqlite-queue.js"

function pooled<S extends Datasource, P>(cache: Map<string, P>, source: S, open: (source: S) => P): P {
    const existing = cache.get(source.id)
    if (existing) return existing
    const pool = open(source)
    cache.set(source.id, pool)
    return pool
}

async function waitForPoolClosures(closures: Promise<void>[]): Promise<void> {
    const results = await Promise.allSettled(closures)
    if (results.some((result) => result.status === "rejected")) {
        throw new ServiceError("unavailable", "无法正常关闭数据源连接池。", "datasource_pool_close_failed")
    }
}

/** Owns the connection pools and SQLite worker queues of one application instance. */
export class SourceAccess implements DatasourceAccess {
    private readonly mysqlPools = new Map<string, ReturnType<typeof createMysqlPool>>()
    private readonly postgresPools = new Map<string, ReturnType<typeof createPostgresPool>>()
    private readonly sqliteQueues = new Map<string, SqliteQueue>()
    private readonly releasing = new Map<string, Promise<void>>()
    private readonly connections = new Map<string, Datasource["config"]>()
    private shutdown?: Promise<void>

    constructor(private readonly storage: Pick<Storage, "dataDir">) {}

    private checkConnection({ id, engine, config }: Datasource): Promise<never> | undefined {
        if (this.shutdown || this.releasing.has(id)) throw new ServiceError("unavailable", "数据源连接正在关闭。")
        if (engine === "mysql" || engine === "postgresql") {
            // Another application instance may have updated the same persisted connection.
            const previous = this.connections.get(id)
            if (previous && !isDeepStrictEqual(previous, config)) {
                return this.release(id).then(() => {
                    throw new ServiceError("conflict", "数据库连接已更新，请刷新后重试。", "workspace_source_changed")
                })
            }
            this.connections.set(id, config)
        }
    }

    async describe(source: Datasource, detailed = true, signal?: AbortSignal): Promise<SchemaRead> {
        const closing = this.checkConnection(source)
        if (closing) return closing
        switch (source.engine) {
            case "file":
            case "sqlite": {
                const queue = pooled(this.sqliteQueues, source, () => new SqliteQueue())
                return queue.run(() => describeSqlite(source, this.storage, detailed, signal), signal)
            }
            case "postgresql": return describePostgres(source, pooled(this.postgresPools, source, createPostgresPool), detailed, signal)
            case "mysql": return describeMysql(source, pooled(this.mysqlPools, source, createMysqlPool), detailed, signal)
            default: throw new ServiceError("forbidden", "该来源不支持数据库结构读取。")
        }
    }

    async execute(source: Datasource, query: CompiledQuery, signal?: AbortSignal): Promise<QueryRow[]> {
        const closing = this.checkConnection(source)
        if (closing) return closing
        switch (source.engine) {
            case "file":
            case "sqlite": {
                const queue = pooled(this.sqliteQueues, source, () => new SqliteQueue())
                return queue.run(() => executeSqlite(source, query, this.storage, signal), signal)
            }
            case "postgresql": return executePostgres(pooled(this.postgresPools, source, createPostgresPool), query, signal)
            case "mysql": return executeMysql(pooled(this.mysqlPools, source, createMysqlPool), query, signal)
            default: throw new ServiceError("forbidden", "该来源不支持数据库查询。")
        }
    }

    release(id: string): Promise<void> {
        const inProgress = this.releasing.get(id)
        if (inProgress) return inProgress
        const mysql = this.mysqlPools.get(id)
        const postgres = this.postgresPools.get(id)
        const sqlite = this.sqliteQueues.get(id)
        this.connections.delete(id)
        if (!mysql && !postgres && !sqlite) return Promise.resolve()
        this.mysqlPools.delete(id)
        this.postgresPools.delete(id)
        this.sqliteQueues.delete(id)
        const closures = [mysql, postgres].map(async (pool) => pool?.end())
        if (sqlite) closures.push(sqlite.close())
        const closing = waitForPoolClosures(closures)
            .finally(() => this.releasing.delete(id))
        this.releasing.set(id, closing)
        return closing
    }

    close(): Promise<void> {
        if (!this.shutdown) {
            const ids = new Set([
                ...this.releasing.keys(),
                ...this.mysqlPools.keys(),
                ...this.postgresPools.keys(),
                ...this.sqliteQueues.keys(),
            ])
            this.shutdown = waitForPoolClosures(Array.from(ids, (id) => this.release(id)))
        }
        return this.shutdown
    }
}
