import { uuidSchema } from "@shared/schemas/identifiers"

// Keep only the opaque ID needed to check a lost reply. No row data or confirmation tokens.
export function restoreExecution(storageKey: string, pending: "checking" | "unknown") {
    try {
        const executionId = sessionStorage.getItem(storageKey)
        if (!executionId) return { step: "idle" } as const
        if (uuidSchema.safeParse(executionId).success) return { step: pending, executionId } as const
    } catch {
        // Without a recoverable ID, a lost response would leave no way to check the outcome.
    }
    return { step: "blocked" } as const
}

export function clearExecution(storageKey: string, executionId: string) {
    try {
        if (sessionStorage.getItem(storageKey) === executionId) sessionStorage.removeItem(storageKey)
    } catch {
        // A stale ID only causes an extra status check on the next visit.
    }
}
