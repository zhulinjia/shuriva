import type { WorkspaceSummary } from "@shared/schemas/workspace-summary"
import type { CommunitySection } from "../navigation"
import { Database, LayoutGrid, ListTree, LogOut, Settings, ShieldCheck, Table2 } from "lucide-react"
import { useState } from "react"
import { InstanceActivity } from "./instance-activity"
import { BrandGlyph } from "@/components/layout/brand-glyph"
import { Button } from "@/components/ui/button"
import { Avatar, AvatarFallback } from "@/components/ui/avatar"
import { Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupContent, SidebarGroupLabel, SidebarHeader, SidebarMenu, SidebarMenuBadge, SidebarMenuButton, SidebarMenuItem, SidebarRail, SidebarSeparator, SidebarTrigger } from "@/components/ui/sidebar"
import { useSidebar } from "@/components/ui/use-sidebar"

export function MobileNavigation() {
  const { isMobile, openMobile } = useSidebar()
  if (!isMobile) return null
  return <SidebarTrigger type="button" aria-label="打开导航" aria-expanded={openMobile} className="size-8 shrink-0" />
}

export function CommunitySidebar({ section, selection, workspaces, workspacesLoading, workspacesError, username, onSection, onSelect, onLogout }: {
  section: CommunitySection
  selection: string | null
  workspaces: readonly WorkspaceSummary[]
  workspacesLoading: boolean
  workspacesError: boolean
  username: string
  onSection: (section: CommunitySection) => void
  onSelect: (selection: string | null) => void
  onLogout: () => void
}) {
  const { isMobile, setOpenMobile } = useSidebar()
  const [activity, setActivity] = useState(false)
  const closeMobile = () => { if (isMobile) setOpenMobile(false) }
  const sectionClick = (next: CommunitySection) => { onSection(next); closeMobile() }
  const selectClick = (next: string | null) => { onSelect(next); closeMobile() }
  const recent = workspaces.filter((workspace) => !workspace.unavailable).slice(0, 4)
  return (
    <>
    <Sidebar collapsible="icon" aria-label="应用侧栏">
      <BrandHeader />
      <SidebarContent>
        <SidebarGroup>
          <SidebarMenu aria-label="主导航">
            <SidebarMenuItem>
              <SidebarMenuButton tooltip="我的工作台" aria-label="我的工作台" isActive={section === "workspaces"}
                onClick={() => selectClick(null)}>
                <LayoutGrid aria-hidden="true" /><span>我的工作台</span>
              </SidebarMenuButton>
              {!!workspaces.length && <SidebarMenuBadge>{workspaces.length}</SidebarMenuBadge>}
            </SidebarMenuItem>
            <SidebarMenuItem>
              <SidebarMenuButton tooltip="数据源" aria-label="数据源" isActive={section === "sources"} onClick={() => sectionClick("sources")}>
                <Database aria-hidden="true" /><span>数据源</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
            <SidebarMenuItem>
              <SidebarMenuButton tooltip="模型服务" aria-label="模型服务" isActive={section === "settings"} onClick={() => sectionClick("settings")}>
                <Settings aria-hidden="true" /><span>模型服务</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
            <SidebarMenuItem>
              <SidebarMenuButton tooltip="AI 执行日志" aria-label="AI 执行日志" isActive={section === "ai-logs"} onClick={() => sectionClick("ai-logs")}>
                <ListTree aria-hidden="true" /><span>AI 执行日志</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroup>
        {recent.length > 0 && !workspacesLoading && !workspacesError && (
          <SidebarGroup>
            <SidebarGroupLabel>最近修改</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu aria-label="最近修改的工作台">
                {recent.map((workspace) => (
                  <SidebarMenuItem key={workspace.id}>
                    <SidebarMenuButton tooltip={workspace.title} isActive={selection === workspace.id && section === "workspaces"}
                      onClick={() => selectClick(workspace.id)}>
                      <Table2 aria-hidden="true" /><span>{workspace.title}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                ))}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        )}
      </SidebarContent>
      <SessionFooter username={username} onLogout={onLogout} onActivity={() => { closeMobile(); setActivity(true) }} />
      <SidebarRail />
    </Sidebar>
    {activity && <InstanceActivity close={() => setActivity(false)} />}
    </>
  )
}

function BrandHeader() {
  const { isMobile, open } = useSidebar()
  const toggleLabel = isMobile ? "关闭导航" : open ? "收起侧栏" : "展开侧栏"
  return (
    <SidebarHeader>
      <div className="flex h-12 items-center gap-2 px-1.5 group-data-[collapsible=icon]:px-0">
        <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-sidebar-primary text-sidebar-primary-foreground group-data-[collapsible=icon]:hidden">
          <BrandGlyph />
        </span>
        <div className="min-w-0 flex-1 group-data-[collapsible=icon]:hidden">
          <div className="font-semibold">Shuriva</div>
          <div className="truncate text-caption text-muted-foreground">Community · 自部署</div>
        </div>
        <SidebarTrigger type="button" className="size-8 shrink-0" aria-label={toggleLabel} title={toggleLabel} aria-expanded={isMobile || open} />
      </div>
    </SidebarHeader>
  )
}

function SessionFooter({ username, onLogout, onActivity }: { username: string; onLogout: () => void; onActivity: () => void }) {
  return (
    <SidebarFooter>
      <SidebarSeparator />
      <div className="flex items-center gap-1 py-1 group-data-[collapsible=icon]:flex-col">
        <Avatar size="sm" className="group-data-[collapsible=icon]:hidden">
          <AvatarFallback>{username.slice(0, 1).toUpperCase()}</AvatarFallback>
        </Avatar>
        <span className="min-w-0 flex-1 truncate text-sm group-data-[collapsible=icon]:hidden">{username}</span>
        <Button variant="ghost" size="icon-sm" aria-label="实例与会话" title="实例与会话" aria-haspopup="dialog" onClick={onActivity}>
          <ShieldCheck aria-hidden="true" />
        </Button>
        <Button variant="ghost" size="icon-sm" aria-label="退出登录" title="退出登录" onClick={onLogout}>
          <LogOut aria-hidden="true" />
        </Button>
      </div>
    </SidebarFooter>
  )
}
