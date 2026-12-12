import { useWarnBeforeUnload } from "@/hooks/use-warn-before-unload"
import { lazy, Suspense, useEffect, useRef, useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useBlocker, useLocation, useNavigate, useSearchParams } from "react-router"
import { Button } from "@/components/ui/button"
import { SidebarProvider } from "@/components/ui/sidebar"
import { ApiError } from "@/services/api/http"
import { getWorkspace } from "@/services/api/workspaces"
import type { StoredWorkspace } from "@shared/schemas/workspace-response"
import type { CommunitySection } from "./navigation"
import { workspaceListQuery } from "./queries"
import { CommunitySidebar } from "./layout/community-sidebar"
import { CommunityTopbar } from "./layout/community-topbar"

const SourcePage = lazy(async () => ({ default: (await import("./datasources/source-page")).SourcePage }))
const AiSettingsPage = lazy(async () => ({ default: (await import("./ai/settings/ai-settings-page")).AiSettingsPage }))
const LiveWorkspacesPage = lazy(async () => ({ default: (await import("./workspaces/workspaces-page")).LiveWorkspacesPage }))

function workspaceLocation(id: string | null) {
    return id ? `/community?workspace=${encodeURIComponent(id)}` : "/community"
}

export function CommunityShell({ username, onLogout }: { username: string; onLogout: () => Promise<void> }) {
    const client = useQueryClient()
    const navigate = useNavigate()
    const location = useLocation()
    const [params] = useSearchParams()
    const tab = params.get("section")
    const section: CommunitySection = tab === "sources" || tab === "settings" ? tab : "workspaces"
    const selection = section === "workspaces" ? params.get("workspace") : null
    const selectedId = selection && selection !== "new" ? selection : null
    // Keep the active editor through its first save. A fresh creation visit has its own history key.
    const editorKey = selection === "new" ? location.key : location.state?.draftEntryKey ?? selection ?? "catalog"
    const [dirty, setDirty] = useState(false)
    const [logoutError, setLogoutError] = useState(false)
    const safeDestination = useRef<string | null>(null)
    const workspaces = useQuery(workspaceListQuery)
    const detailKey = ["live-workspace", selectedId] as const
    const detail = useQuery({
        queryKey: detailKey,
        queryFn: () => getWorkspace(selectedId!),
        enabled: !!selectedId, retry: false, gcTime: 0,
        refetchOnWindowFocus: false, refetchOnReconnect: false,
    })
    const blocker = useBlocker(({ currentLocation, nextLocation }) =>
        dirty && nextLocation.pathname + nextLocation.search !== safeDestination.current &&
        currentLocation.pathname + currentLocation.search !== nextLocation.pathname + nextLocation.search,
    )
    useEffect(() => {
        if (blocker.state !== "blocked") return
        if (window.confirm("当前修改尚未保存，确定离开吗？")) blocker.proceed()
        else blocker.reset()
    }, [blocker])
    useWarnBeforeUnload(dirty)

    const changeSelection = (next: string | null) => { if (selection !== next || section !== "workspaces") void navigate(workspaceLocation(next)) }
    const changeSection = (next: CommunitySection) => {
        if (next !== section) void navigate(next === "workspaces" ? "/community" : `/community?section=${next}`)
    }
    const saved = (workspace: StoredWorkspace) => {
        client.setQueryData(["live-workspace", workspace.id], workspace)
        if (selectedId === workspace.id) return
        const destination = workspaceLocation(workspace.id)
        safeDestination.current = destination
        void Promise.resolve(navigate(destination, { replace: true, state: { draftEntryKey: editorKey } })).finally(() => { safeDestination.current = null })
    }
    const handleLogout = async () => {
        if (dirty && !window.confirm("当前修改尚未保存，确定退出吗？")) return
        setLogoutError(false)
        try {
            await onLogout()
        } catch (error) {
            if (!(error instanceof ApiError && error.status === 401)) setLogoutError(true)
        }
    }

    return (
        <SidebarProvider>
            <a href="#main-content" className="sr-only focus:not-sr-only focus:fixed focus:top-4 focus:left-4 focus:z-50 focus:rounded-md focus:bg-card focus:px-3 focus:py-2 focus:text-body">跳到主要内容</a>
            <CommunitySidebar section={section} selection={selection} workspaces={workspaces.data ?? []}
                workspacesLoading={workspaces.isPending} workspacesError={workspaces.isError} username={username}
                onSection={changeSection} onSelect={changeSelection} onLogout={handleLogout} />
            <div className="flex min-h-svh min-w-0 flex-1 flex-col">
                <CommunityTopbar section={section} selection={selection} title={detail.data?.document.title}
                    username={username} onWorkspaces={() => changeSelection(null)} onSettings={() => changeSection("settings")} />
                {logoutError && <p role="alert" className="px-4 pt-3 text-sm text-destructive">退出登录失败，请检查服务连接后重试。</p>}
                <main id="main-content" className="min-w-0 flex-1">
                    <Suspense fallback={<p role="status" className="p-6">正在加载页面…</p>}>
                        {section === "settings" ? <AiSettingsPage onDirtyChange={setDirty} />
                            : section === "sources" ? <SourcePage onDirtyChange={setDirty} />
                            : selectedId && !detail.data ? (
                                detail.isError ? <div className="p-6" role="alert">
                                    <p>工作台不存在、版本不受支持或读取失败。</p>
                                    <Button variant="outline" onClick={() => void detail.refetch()}>重试</Button>
                                    <Button variant="ghost" onClick={() => changeSelection(null)}>返回工作台列表</Button>
                                </div> : <p role="status" className="p-6">正在读取工作台…</p>
                            ) : <LiveWorkspacesPage key={editorKey} selected={selection === "new" ? "new" : detail.data ?? null}
                                onSelect={changeSelection} onSaved={saved} onAddSource={() => changeSection("sources")}
                                onDirtyChange={setDirty} onAiSettings={() => changeSection("settings")} />}
                    </Suspense>
                </main>
            </div>
        </SidebarProvider>
    )
}
