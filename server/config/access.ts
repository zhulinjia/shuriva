import { AuthStore } from "../auth/store.js"
import type { Storage } from "../storage.js"
import { isHttpsOrigin } from "./https-origin.js"

// Only fixed operator-facing messages belong here. Never include environment values.
export class ServerAccessError extends Error {}

export function serverAccessSettings(environment: NodeJS.ProcessEnv) {
    const { SHURIVA_PRODUCTION: mode, SHURIVA_ORIGIN: origin, SHURIVA_SECURE_COOKIE: secure } = environment
    if (mode === undefined || mode === "0") {
        return { production: false, allowedOrigin: origin, secureCookie: secure === "true" }
    }
    if (mode !== "1") throw new ServerAccessError("SHURIVA_PRODUCTION must be 0 or 1")
    if (!isHttpsOrigin(origin)) {
        throw new ServerAccessError("SHURIVA_ORIGIN must be a canonical HTTPS origin, for example https://app.example.com")
    }
    if (secure !== "true") throw new ServerAccessError("SHURIVA_SECURE_COOKIE must be true in production")
    return { production: true, allowedOrigin: origin, secureCookie: true }
}

export function readServerAccess(storage: Pick<Storage, "db">, environment: NodeJS.ProcessEnv) {
    const settings = serverAccessSettings(environment)
    if (!settings.production) return settings
    const admin = new AuthStore(storage.db).readCredentials()
    if (!admin?.username.trim() || !admin.passwordHash.trim()) {
        throw new ServerAccessError("Initialize the administrator with pnpm admin before starting in production")
    }
    return settings
}
