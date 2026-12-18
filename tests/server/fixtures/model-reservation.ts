import Database from "better-sqlite3"
import { ModelPolicy } from "../../../server/ai/model-policy.js"
import { ServiceError } from "../../../server/errors.js"

const file = process.argv[2]
if (!process.send || !file) throw new Error("The model reservation fixture requires a disposable instance")
const db = new Database(file, { fileMustExist: true })
try {
    const policy = new ModelPolicy(db, { dailyTokens: 100 }, () => new Date("2026-12-18T23:59:00Z"))
    // Simulate a process stopping after dispatch, with no final usage report.
    policy.reserve("https://model.test/generate", 40, 60)
} catch (error) {
    if (!(error instanceof ServiceError) || error.reason !== "ai_daily_budget_exhausted") throw error
    process.exitCode = 10
} finally {
    db.close()
}
