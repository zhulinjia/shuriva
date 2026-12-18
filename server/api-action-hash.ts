import type { Storage } from "./storage.js"

// Approval and dispatch must agree on the namespace used by already issued tickets.
export function apiActionHash(storage: Pick<Storage, "fingerprint">) {
    return (...parts: unknown[]) => storage.fingerprint(JSON.stringify(["api-action/v1", ...parts]))
}
