class SessionLifecycle {
    #generation = 0
    #channel?: BroadcastChannel
    readonly #listeners = new Set<() => void>()

    get generation() {
        return this.#generation
    }

    markChanged() {
        this.#generation++
    }

    watchOtherTabs(onChange: () => void) {
        if (typeof BroadcastChannel === "undefined") return
        const channel = new BroadcastChannel("shuriva-community-session")
        this.#channel = channel
        channel.onmessage = ({ data }) => {
            if (data === "changed") onChange()
        }
        return () => {
            this.#channel = undefined
            channel.close()
        }
    }

    notifyOtherTabs() {
        this.#channel?.postMessage("changed")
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
