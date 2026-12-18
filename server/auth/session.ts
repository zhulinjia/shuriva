import { createHash, randomBytes } from "node:crypto"
import { verify } from "argon2"
import { ServiceError } from "../errors.js"
export type AdminCredentials = { username: string; passwordHash: string }

type SessionStore = {
    readCredentials(): AdminCredentials | undefined
    username(): string | null
    issueSession(verified: AdminCredentials, tokenHash: string, now: number, expiresAt: number): boolean
    expiresAt(tokenHash: string): number | undefined
    revoke(tokenHash: string): void
    revokeOthers(tokenHash: string): number
}

export const SESSION_DURATION_MS = 7 * 24 * 60 * 60 * 1000

const LOGIN_WINDOW_MS = 15 * 60_000
const MAX_ATTEMPTS = 8
const MAX_TRACKED_IPS = 10_000
// A fixed non-credential hash makes unknown-user attempts pay the same password
// verification cost as a normal login, even before an administrator is configured.
const DUMMY_HASH = "$argon2id$v=19$m=65536,t=3,p=4$eircBXQEQEZr3lbSqc1MRw$88cVkX1DHSX+gJP3O9K1cd8RVcRBvk3fB3/uU/DSqgw"

type AttemptWindow = { count: number; until: number }
type PasswordVerifier = (passwordHash: string, password: string) => Promise<boolean>

function hashToken(token: string): string {
    return createHash("sha256").update(token).digest("hex")
}

export class SessionService {
    readonly #attempts = new Map<string, AttemptWindow>()
    readonly #store: SessionStore
    readonly #verifyPassword: PasswordVerifier

    constructor(store: SessionStore, verifyPassword: PasswordVerifier = verify) {
        this.#store = store
        this.#verifyPassword = verifyPassword
    }

    async login(ip: string, username: string, password: string) {
        const now = Date.now()
        this.reserveAttempt(ip, now)
        const admin = this.#store.readCredentials()
        const passwordMatches = await this.#verifyPassword(admin?.passwordHash ?? DUMMY_HASH, password)
        if (!admin || username !== admin.username || !passwordMatches) {
            throw new ServiceError("unauthorized", "Invalid credentials")
        }

        const token = randomBytes(32).toString("base64url")
        if (!this.#store.issueSession(admin, hashToken(token), now, now + SESSION_DURATION_MS)) {
            throw new ServiceError("unauthorized", "Invalid credentials")
        }
        this.#attempts.delete(ip)
        return { token, username: admin.username }
    }

    username() {
        return this.#store.username()
    }

    isAuthenticated(token: string | undefined): boolean {
        if (!token || token.length > 128) return false
        return (this.#store.expiresAt(hashToken(token)) ?? 0) > Date.now()
    }

    logout(token: string | undefined): void {
        if (token) this.#store.revoke(hashToken(token))
    }

    revokeOthers(token: string | undefined) {
        if (!token || token.length > 128) throw new ServiceError("unauthorized", "Authentication required")
        return this.#store.revokeOthers(hashToken(token))
    }

    private reserveAttempt(ip: string, now: number): void {
        let attempt = this.#attempts.get(ip)
        if (!attempt || attempt.until <= now) {
            if (this.#attempts.size >= MAX_TRACKED_IPS && !attempt) {
                for (const [key, window] of this.#attempts) {
                    if (window.until <= now) this.#attempts.delete(key)
                }
                if (this.#attempts.size >= MAX_TRACKED_IPS) {
                    throw new ServiceError("rate_limited", "Too many attempts; try again later")
                }
            }
            attempt = { count: 0, until: now + LOGIN_WINDOW_MS }
            this.#attempts.set(ip, attempt)
        }
        if (attempt.count >= MAX_ATTEMPTS) {
            throw new ServiceError("rate_limited", "Too many attempts; try again later")
        }
        // Reserve before awaiting password verification so parallel requests share the same limit.
        attempt.count += 1
    }
}
