import { createInitialMockState } from "./fixtures.js"
import type { MockDatabaseState } from "./types.js"

const STORAGE_KEY = "shuriva-demo-v1"

function isMockDatabaseState(value: unknown): value is MockDatabaseState {
    if (!value || typeof value !== "object") return false
    const candidate = value as Partial<MockDatabaseState>
    return (
        candidate.schemaVersion === 1 &&
        Array.isArray(candidate.datasources) &&
        Array.isArray(candidate.workspaces) &&
        typeof candidate.policies === "object" &&
        candidate.policies !== null
    )
}

/** Re-read inside the write lock so another tab's saved changes are preserved. */
function readStateForWrite(): MockDatabaseState {
    try {
        const raw = globalThis.localStorage.getItem(STORAGE_KEY)
        if (!raw) return createInitialMockState()
        const parsed: unknown = JSON.parse(raw)
        if (isMockDatabaseState(parsed)) return parsed
    } catch {
        throw new Error("浏览器存储无法读取，未覆盖已有数据；当前草稿仍保留。")
    }
    throw new Error("浏览器存储数据格式无效，未覆盖已有数据；当前草稿仍保留。")
}

// A rejected callback promise releases the lock even when a storage operation throws.
async function withWriteLock<T>(write: () => Promise<T>): Promise<T> {
    const locks = globalThis.navigator?.locks
    return locks ? locks.request(STORAGE_KEY, write) : write()
}

export class MockStore {
    #cachedState = createInitialMockState()
    #cachedValue: string | null = null

    read(): MockDatabaseState {
        try {
            const value = globalThis.localStorage?.getItem(STORAGE_KEY) ?? null
            if (value !== this.#cachedValue) {
                const next: unknown = value === null ? createInitialMockState() : JSON.parse(value)
                if (isMockDatabaseState(next)) {
                    this.#cachedState = next
                    this.#cachedValue = value
                }
            }
        } catch {
            // A temporarily unreadable store can still display the last successful snapshot.
        }
        return this.#cachedState
    }

    change<T>(update: (state: MockDatabaseState) => T): Promise<T> {
        return withWriteLock(async () => {
            const next = readStateForWrite()
            const result = update(next)
            this.#persist(next)
            return structuredClone(result)
        })
    }

    reset(): Promise<void> {
        return withWriteLock(async () => this.#persist(createInitialMockState()))
    }

    #persist(next: MockDatabaseState) {
        const serialized = JSON.stringify(next)
        try {
            globalThis.localStorage.setItem(STORAGE_KEY, serialized)
        } catch {
            throw new Error("浏览器存储不可用，无法保存；当前草稿仍保留。")
        }
        this.#cachedState = next
        this.#cachedValue = serialized
    }
}
