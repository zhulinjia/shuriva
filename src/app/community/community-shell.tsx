import { SourceDescriptionJobs } from "./datasources/source-descriptions"
import { ConfirmDialog } from "@/components/common/confirm-dialog"
import { useMediaQuery } from "@/hooks/use-media-query"
import { useCommunityLeave } from "./use-community-leave"
import { WorkspaceInputs } from "./workspaces/workspace-inputs"
import { lazy, Suspense, useEffect, useRef, useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useLocation, useNavigate, useSearchParams } from "react-router"
import { Button } from "@/components/ui/button"
import { SidebarProvider } from "@/components/ui/sidebar"
import { getWorkspace } from "@/services/api/workspaces"
import type { StoredWorkspace } from "@shared/schemas/workspace-response"
import { workspaceEditorKey, type CommunitySection } from "./navigation"
import { onSourceScopeReset, subscribeToSourceChanges, subscribeToWorkspaceChanges, workspaceDetailKey, workspaceListQuery } from "./queries"
import { CommunitySidebar, MobileNavigation } from "./layout/community-sidebar"

const SourcePage = lazy(async () => ({ default: (await import("./datasources/source-page")).SourcePage }))
const AiSettingsPage = lazy(async () => ({ default: (await import("./ai/settings/ai-settings-page")).AiSettingsPage }))
const ExecutionLogs = lazy(() => import("./log-center/execution-logs"))
const LiveWorkspacesPage = lazy(async () => ({ default: (await import("./workspaces/workspaces-page")).LiveWorkspacesPage }))

function workspaceLocation(id: string | null) {
    return id ? `/community?workspace=${encodeURIComponent(id)}` : "/community"
}

export function CommunityShell({ username, onLogout }: { username: string; onLogout: () => Promise<void> }) {
    const client = useQueryClient()
    useEffect(() => subscribeToSourceChanges(client), [client])
    useEffect(() => subscribeToWorkspaceChanges(client), [client])
    const navigate = useNavigate()
    const location = useLocation()
    const [params] = useSearchParams()
    const tab = params.get("section")
    const section: CommunitySection = tab === "sources" || tab === "settings" || tab === "ai-logs" ? tab : "workspaces"
    const selection = section === "workspaces" ? params.get("workspace") : null
    const selectedId = selection && selection !== "new" ? selection : null
    const editorKey = workspaceEditorKey(location)
    const compact = useMediaQuery("(max-width: 1160px)")
    const [sidebarOpen, setSidebarOpen] = useState<boolean>()
    const [inputs] = useState(() => new WorkspaceInputs())
    useEffect(() => inputs.watchReload(), [inputs])
    useEffect(() => onSourceScopeReset((owner, id) => {
        if (owner === client) inputs.invalidateSource(id)
    }), [client, inputs])
    const safeDestination = useRef<string | null>(null)
    const { setDirty, setSaving, logoutError, handleLogout, dialog } = useCommunityLeave(onLogout, safeDestination, () => {
        if (selection === "new") inputs.endCreation(editorKey)
    })
    const workspaces = useQuery(workspaceListQuery)
    const detailKey = workspaceDetailKey(selectedId)
    const detail = useQuery({
        queryKey: detailKey,
        queryFn: () => getWorkspace(selectedId!),
        enabled: !!selectedId, retry: false, gcTime: 0,
        refetchOnWindowFocus: false, refetchOnReconnect: false,
    })

    const changeSelection = (next: string | null) => { if (selection !== next || section !== "workspaces") void navigate(workspaceLocation(next)) }
    const changeSection = (next: CommunitySection) => {
        if (next !== section || next === "ai-logs" && params.has("trace"))
            void navigate(next === "workspaces" ? "/community" : `/community?section=${next}`)
    }
    const saved = (workspace: StoredWorkspace) => {
        client.setQueryData(workspaceDetailKey(workspace.id), workspace)
        if (selectedId === workspace.id) return
        const destination = workspaceLocation(workspace.id)
        safeDestination.current = destination
        void Promise.resolve(navigate(destination, { replace: true, state: { draftEntryKey: editorKey } })).finally(() => { safeDestination.current = null })
    }

    return (
        // Settle the canvas width in one step so charts and tables don't reflow on every animation frame.
        <SidebarProvider open={sidebarOpen ?? !compact} onOpenChange={setSidebarOpen}
            className="[&_[data-slot=sidebar-gap]]:transition-none [&_[data-slot=sidebar-container]]:transition-none">
            <a href="#main-content" className="sr-only focus:not-sr-only focus:fixed focus:top-4 focus:left-4 focus:z-50 focus:rounded-md focus:bg-card focus:px-3 focus:py-2 focus:text-body">跳到主要内容</a>
            <CommunitySidebar section={section} selection={selection} workspaces={workspaces.data ?? []}
                workspacesLoading={workspaces.isPending} workspacesError={workspaces.isError} username={username}
                onSection={changeSection} onSelect={changeSelection} onLogout={handleLogout} />
            <div className="flex min-h-svh min-w-0 flex-1 flex-col">
                {logoutError && <p role="alert" className="px-4 pt-3 text-sm text-destructive">退出登录失败，请检查服务连接后重试。</p>}
                <main id="main-content" className="min-w-0 flex-1 [--spacing-topbar:0px]">
                    <SourceDescriptionJobs>
                        <Suspense fallback={<div className="flex items-center gap-2 p-6"><MobileNavigation /><p role="status">正在加载页面…</p></div>}>
                            {section === "settings" ? <AiSettingsPage onDirtyChange={setDirty} onPendingChange={setSaving} />
                                : section === "ai-logs" ? <ExecutionLogs workspaces={workspaces.data ?? []} />
                                : section === "sources" ? <SourcePage onDirtyChange={setDirty} onPendingChange={setSaving}
                                onAskTable={(sourceId, table) => {
                                    const request = inputs.prepareTable(sourceId, table)
                                    void navigate(workspaceLocation("new"), { state: { request } })
                                }} />
                                : selectedId && !detail.data ? (
                                    detail.isError ? <div className="p-6" role="alert">
                                        <div className="flex items-center gap-2"><MobileNavigation /><p>工作台不存在、版本不受支持或读取失败。</p></div>
                                        <Button variant="outline" onClick={() => void detail.refetch()}>重试</Button>
                                        <Button variant="ghost" onClick={() => changeSelection(null)}>返回工作台列表</Button>
                                    </div> : <div className="flex items-center gap-2 p-6"><MobileNavigation /><p role="status">正在读取工作台…</p></div>
                                ) : <LiveWorkspacesPage key={editorKey} inputs={inputs} selected={selection === "new" ? "new" : detail.data ?? null}
                                    onSelect={changeSelection} onSaved={saved}
                                    onDirtyChange={setDirty} onPendingChange={setSaving} />}
                        </Suspense>
                    </SourceDescriptionJobs>
                </main>
            </div>
            <ConfirmDialog {...dialog} />
        </SidebarProvider>
    )
}
