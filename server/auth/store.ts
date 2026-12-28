import type Database from "better-sqlite3"
import { ServiceError } from "../errors.js"
import type { AdminCredentials } from "./session.js"

export class AuthStore {
    readonly #db: Database.Database
    readonly #credentials
    readonly #accountName
    readonly #expiry
    readonly #revoke

    constructor(db: Database.Database) {
        this.#db = db
        this.#credentials = db.prepare<[], AdminCredentials>("SELECT username, password_hash AS passwordHash FROM admin WHERE id = 1")
        this.#accountName = db.prepare<[], { username: string }>("SELECT username FROM admin WHERE id = 1")
        this.#expiry = db.prepare<[string], { expires_at: number }>("SELECT expires_at FROM sessions WHERE token_hash = ?")
        this.#revoke = db.prepare("DELETE FROM sessions WHERE token_hash = ?")
    }

    readCredentials() { return this.#credentials.get() }

    username() { return this.#accountName.get()?.username ?? null }

    expiresAt(tokenHash: string) { return this.#expiry.get(tokenHash)?.expires_at }

    revoke(tokenHash: string) { this.#revoke.run(tokenHash) }

    expire(now: number) {
        this.#db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(now)
    }

    revokeOthers(tokenHash: string) {
        return this.#db.transaction(() => {
            // A competing logout or password reset may have completed since the HTTP access check.
            const now = Date.now()
            if ((this.expiresAt(tokenHash) ?? 0) <= now) throw new ServiceError("unauthorized", "Authentication required")
            return this.#db.prepare("DELETE FROM sessions WHERE token_hash <> ? AND expires_at > ?").run(tokenHash, now).changes
        }).immediate()
    }

    issueSession(verified: AdminCredentials, tokenHash: string, now: number, expiresAt: number) {
        // Verify the credential version under the same lock as the session insert.
        return this.#db.transaction(() => {
            const current = this.readCredentials()
            if (current?.username !== verified.username || current.passwordHash !== verified.passwordHash) return false
            this.expire(now)
            this.#db.prepare("INSERT INTO sessions(token_hash, expires_at) VALUES (?, ?)").run(tokenHash, expiresAt)
            return true
        }).immediate()
    }

    saveAdmin(username: string, passwordHash: string, expectedHash?: string) {
        this.#db.transaction(() => {
            const result = expectedHash !== undefined
                ? this.#db.prepare("UPDATE admin SET password_hash = ? WHERE id = 1 AND username = ? AND password_hash = ?").run(passwordHash, username, expectedHash)
                : this.#db.prepare("INSERT INTO admin(id, username, password_hash) VALUES (1, ?, ?) ON CONFLICT(id) DO NOTHING").run(username, passwordHash)
            if (!result.changes) throw new ServiceError("conflict", "Administrator account changed. Run the command again.")
            this.#db.prepare("DELETE FROM sessions").run()
        }).immediate()
    }
}
