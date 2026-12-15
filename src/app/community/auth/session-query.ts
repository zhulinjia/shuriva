import { queryOptions, type QueryClient } from "@tanstack/react-query"
import type { PublicSession } from "../../../../shared/schemas/session.js"
import { getSession } from "../../../services/api/auth.js"
import { browserSession } from "../../../services/api/session-lifecycle.js"

const sessionKey = ["live-session"] as const

function clearSessionData(client: QueryClient) {
    client.removeQueries({ predicate: ({ queryKey }) => queryKey[0] !== sessionKey[0] })
    client.getMutationCache().clear()
}

export const sessionQuery = queryOptions({
    queryKey: sessionKey,
    queryFn: async ({ signal, client }) => {
        const generation = browserSession.generation
        const session = await getSession(signal)
        if (!session && !signal.aborted && generation === browserSession.generation && client.getQueryData(sessionKey)) {
            browserSession.markChanged()
            clearSessionData(client)
        }
        return session
    },
    retry: false,
})

export function replaceCachedSession(client: QueryClient, session: PublicSession | null) {
    // Cancel the previous session read before publishing the login or logout result.
    void client.cancelQueries({ queryKey: sessionQuery.queryKey, exact: true })
    client.setQueryData(sessionQuery.queryKey, session)
    if (session === null) clearSessionData(client)
}

export function watchSessionChanges(client: QueryClient) {
    // Revalidate after a cookie change in another tab, even for the same username.
    return browserSession.watchOtherTabs(() => {
        if (!client.getQueryState(sessionKey)) return
        browserSession.markChanged()
        replaceCachedSession(client, null)
        void client.resetQueries({ queryKey: sessionKey, exact: true })
    })
}
