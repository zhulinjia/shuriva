import { hash } from "argon2"
import { ServiceError } from "../errors.js"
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
        if (password.length < 12 || password.length > 1024) throw new ServiceError("invalid_input", "Password must be 12 to 1024 characters")
        this.#store.saveAdmin(name, await hash(password), this.#expectedHash)
    }
}
