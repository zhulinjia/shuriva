class SessionLifecycle {
    #generation = 0
    readonly #listeners = new Set<() => void>()

    get generation() {
        return this.#generation
    }

    markChanged() {
        this.#generation++
    }

    onExpired(listener: () => void) {
        this.#listeners.add(listener)
        return () => { this.#listeners.delete(listener) }
    }

    expire(generation: number) {
        // A delayed 401 belongs to the session that issued the request.
        if (this.#generation !== generation) return
        this.markChanged()
        for (const listener of this.#listeners) listener()
    }
}

export const browserSession = new SessionLifecycle()
