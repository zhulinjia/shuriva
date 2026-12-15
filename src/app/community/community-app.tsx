import { lazy, Suspense, useEffect } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Button } from "@/components/ui/button"
import { logout } from "@/services/api/auth"
import { browserSession } from "@/services/api/session-lifecycle"
import { LoginPage } from "./auth/login-page"
import { replaceCachedSession, sessionQuery } from "./auth/session-query"
import type { PublicSession } from "@shared/schemas/session"

const CommunityShell = lazy(async () => ({ default: (await import("./community-shell")).CommunityShell }))

function useSessionUpdates() {
    const client = useQueryClient()
    useEffect(() => browserSession.onExpired(() => replaceCachedSession(client, null)), [client])

    return (session: PublicSession | null) => {
        browserSession.markChanged()
        replaceCachedSession(client, session)
        browserSession.notifyOtherTabs()
    }
}

export function CommunityApp() {
    const updateSession = useSessionUpdates()
    const session = useQuery(sessionQuery)
    if (session.isPending) return <div className="p-8 text-sm text-muted-foreground">正在连接服务…</div>
    if (session.isError)
        return (
            <main className="mx-auto max-w-lg p-8">
                <h1 className="text-lg font-semibold">无法连接 Shuriva 服务</h1>
                <p className="mt-2 text-sm text-muted-foreground">请先启动服务端，再刷新页面。</p>
                <Button className="mt-4" variant="outline" onClick={() => void session.refetch()}>
                    重试
                </Button>
            </main>
        )
    if (!session.data) return <LoginPage onLogin={(username) => updateSession({ username })} />
    return (
        <Suspense
            fallback={
                <p role="status" className="p-6">
                    正在打开工作区…
                </p>
            }
        >
            <CommunityShell
                key={browserSession.generation}
                username={session.data.username}
                onLogout={async () => {
                    await logout()
                    updateSession(null)
                }}
            />
        </Suspense>
    )
}
