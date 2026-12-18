import Database from "better-sqlite3"
import { receiveJob, finishJob } from "../sqlite-ipc.js"
import { ServiceError } from "../../errors.js"
import { assertFileRelations, previewFileRelation } from "./relations.js"
import type { SnapshotJob } from "./snapshot.js"
import { writeSnapshot } from "./snapshot-writer.js"

async function execute(job: SnapshotJob) {
    if (job.kind === "prepare") {
        if (job.revision) {
            const db = new Database(job.path, { readonly: true, fileMustExist: true })
            try {
                await db.backup(job.stage)
            } finally {
                db.close()
            }
        }
        return writeSnapshot(job.stage, job.tables, job.selections, job.revision, job.relations)
    }
    const db = new Database(job.path, { readonly: true, fileMustExist: true })
    try {
        return db.transaction(() =>
            job.kind === "preview" ? previewFileRelation(db, job.relation) : assertFileRelations(db, job.relations),
        )()
    } finally {
        db.close()
    }
}

try {
    finishJob({ result: await execute(await receiveJob<SnapshotJob>()) })
} catch (error) {
    const safe = error instanceof ServiceError ? error : new ServiceError("unavailable", "文件数据源暂时无法读取或更新。")
    finishJob({ error: { code: safe.code, message: safe.message, reason: safe.reason } })
}
