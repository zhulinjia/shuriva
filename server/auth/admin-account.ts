import { hash } from "argon2"
import { hasValidAdminPasswordLength } from "../../shared/admin-password.js"
import { ServiceError } from "../errors.js"
import { DEFAULT_REQUEST_BODY_BYTES } from "../request-limits.js"
import type { AuthStore } from "./store.js"

type AdminStore = Pick<AuthStore, "readCredentials" | "saveAdmin">

/** Credentials are compared with the version read before prompting for a new password. */
export class AdminAccountChange {
    readonly username?: string
    readonly #expectedHash?: string
    readonly #store: AdminStore

    constructor(store: AdminStore, reset: boolean) {
        const existing = store.readCredentials()
        if (existing && !reset) throw new ServiceError("conflict", "An administrator already exists. Use admin reset-password to recover access.")
        if (!existing && reset) throw new ServiceError("not_found", "No administrator exists yet")
        this.username = existing?.username
        this.#expectedHash = existing?.passwordHash
        this.#store = store
    }

    async save(username: string, password: string) {
        const name = username.trim()
        if (!name || name.length > 120) throw new ServiceError("invalid_input", "Invalid username")
        if (!hasValidAdminPasswordLength(password)) throw new ServiceError("invalid_input", "Password must be at least 2 characters")
        // The web client must be able to submit the new credentials before we revoke existing sessions.
        if (Buffer.byteLength(JSON.stringify({ username: name, password })) > DEFAULT_REQUEST_BODY_BYTES) {
            throw new ServiceError("invalid_input", "Login request exceeds the server's request body limit")
        }
        this.#store.saveAdmin(name, await hash(password), this.#expectedHash)
    }
}
