import { useCallback, useState } from "react"
import type { TransformRestore } from "./use-workspace-draft"
import { PreviewLeases } from "./runtime/transforms/host"
import { useQuery } from "@tanstack/react-query"
import { WORKSPACE_HISTORY_LIMIT, type WorkspaceVersion } from "@shared/schemas/workspace-versions"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { browserSession } from "@/services/api/session-lifecycle"
import { ApiError } from "@/services/api/http"
import { getWorkspaceVersions } from "@/services/api/workspaces"
import { BlockStatusContext } from "@/components/workspace-blocks/shared/block-status"
import { VersionPreviewBoundary } from "./runtime/version-preview-status"
import { WorkspacePreview } from "./workspace-preview"
import { useVersionPreview } from "./use-version-preview"

type Props = {
    sourceNames: ReadonlyMap<string, string>
    id: string
    revision: number
    onClose: () => void
    onRefresh: () => void
    onRestore: (revision: number, options?: TransformRestore) => void
}

const dateFormat = new Intl.DateTimeFormat("zh-CN", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
})

function versionName(revision: number) {
    return revision === 0 ? "初始预览" : `版本 ${revision}`
}

function versionTime(version: WorkspaceVersion) {
    const timestamp = Date.parse(version.updatedAt ?? "")
    if (Number.isFinite(timestamp)) return dateFormat.format(timestamp)
    return version.revision === 0 ? "首次修改前" : "未记录时间"
}

function summary(version: WorkspaceVersion) {
    if (!version.available) return "版本不可用"
    if (version.restoredFrom !== undefined) return `恢复自${versionName(version.restoredFrom)}`
    if (version.operation === "undo") return "撤销了上一步修改"
    if (version.operation === "redo") return "重做了上一步修改"
    return version.changes[0] ?? version.title
}

function ChangeList({ title, changes, empty }: { title: string; changes: string[]; empty: string }) {
    return (
        <section className="space-y-2">
            <h4 className="text-label font-medium">{title}</h4>
            {changes.length ? (
                <ul className="list-disc space-y-1.5 pl-4 text-label leading-relaxed marker:text-muted-foreground">
                    {changes.map((change, index) => <li key={index}>{change}</li>)}
                </ul>
            ) : <p className="text-label text-muted-foreground">{empty}</p>}
        </section>
    )
}

function VersionDetails({ version, previous, current }: {
    version: WorkspaceVersion
    previous?: WorkspaceVersion
    current: boolean
}) {
    const gap = previous && previous.revision + 1 !== version.revision
    return (
        <div className="space-y-4 wrap-anywhere">
            <ChangeList
                title={gap ? `与上一条保留记录（${versionName(previous.revision)}）相比` : "本次修改"}
                changes={version.changes}
                empty={previous ? "上一版不可用，无法比较。" : current ? "暂无更早的版本。" : "这是最早保留的版本。"}
            />
            {!current && (
                <div className="border-t pt-4">
                    <ChangeList title="恢复后将改变" changes={version.restoreChanges} empty="与当前版本内容相同，无需恢复。" />
                </div>
            )}
        </div>
    )
}

function PreviewBody({ preview, sourceNames }: {
    preview: ReturnType<typeof useVersionPreview>
    sourceNames: Props["sourceNames"]
}) {
    const { layout, scope } = preview
    if (layout.isError) return (
        <div role="alert" className="flex flex-wrap items-center gap-3 pt-4 text-label">
            <span>{layout.error instanceof ApiError ? layout.error.message : "无法读取此版本的工作台。"}</span>
            <Button variant="outline" size="sm" onClick={() => void layout.refetch()}>重试</Button>
        </div>
    )
    if (!layout.data || !scope) return <p role="status" className="pt-4 text-label text-muted-foreground">正在读取工作台布局…</p>
    return (
        <>
            <p className="pt-3 text-caption text-muted-foreground">历史预览省略命名视图、列说明、字典和条件规则。图表按历史范围查询，预览省略自定义日期边界。恢复时会保留这些配置。</p>
            {!!layout.data.displayColumns.length && (
                <p className="pt-1 text-caption text-muted-foreground">
                    仅预览当前有权读取的数据。自定义替换文字已省略，统一显示为“已替换”。无权查看或无法计算的效果显示为“不可预览”。
                </p>
            )}
            {layout.data.hasDefaults && (
                <p className="pt-3 text-caption text-muted-foreground">已应用此版本的默认筛选。可临时输入新值，清空后恢复默认。</p>
            )}
            <WorkspacePreview
                document={layout.data.document}
                sourceNames={sourceNames}
                saved={null}
                live
                versionScope={scope}
            />
        </>
    )
}

type VersionSelection = {
    versions: WorkspaceVersion[]
    index: number
    select: (revision: number) => void
}

function VersionList({ versions, index, select }: VersionSelection) {
    return (
        <div className="hidden min-h-0 space-y-1 overflow-y-auto overscroll-contain border-r bg-muted/30 p-2 sm:block">
            {versions.map((version, i) => (
                <button
                    type="button"
                    key={version.revision}
                    aria-label={`查看${versionName(version.revision)}${i === 0 ? "（当前）" : ""}`}
                    aria-description={`${versionTime(version)}，${summary(version)}`}
                    aria-pressed={index === i}
                    onClick={() => select(version.revision)}
                    className="block w-full rounded-md px-3 py-2 text-left text-label hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-pressed:bg-accent aria-pressed:text-accent-foreground"
                >
                    <span className="flex items-center justify-between font-medium">
                        {versionName(version.revision)}
                        {i === 0 && <span className="text-caption text-primary">当前版本</span>}
                    </span>
                    <span className="block text-caption text-muted-foreground tabular-nums">{versionTime(version)}</span>
                    <span className="block truncate">{summary(version)}</span>
                </button>
            ))}
        </div>
    )
}

function VersionSelect({ versions, index, select }: VersionSelection) {
    const selected = versions[index]
    return (
        <div className="shrink-0 px-3 pt-3 sm:hidden">
            <NativeSelect aria-label="选择版本" className="w-full" value={selected.revision}
                onChange={(event) => select(Number(event.target.value))}>
                {versions.map((version, i) => (
                    <NativeSelectOption key={version.revision} value={version.revision}>
                        {versionName(version.revision)}{i === 0 ? "（当前）" : ""} · {versionTime(version)} · {summary(version)}
                    </NativeSelectOption>
                ))}
            </NativeSelect>
        </div>
    )
}

function VersionPicker({ id, revision, versions, sourceNames, onRestore, onClose, onRefresh }: Props & { versions: WorkspaceVersion[] }) {
    const [selection, select] = useState<number>()
    const index = Math.max(0, versions.findIndex((version) => version.revision === selection))
    const selected = versions[index]
    const preview = useVersionPreview({ id, revision, targetRevision: selected.revision }, selected.available)
    const [leases, setLeases] = useState<string[]>([])
    const register = useCallback((keys: string[]) => {
        setLeases((list) => [...list, ...keys])
        return () => setLeases((list) => list.filter((key) => !keys.includes(key)))
    }, [])
    const document = preview.layout.data?.document
    const expected = document?.components.reduce((n, c) =>
        n + ("transforms" in c ? c.transforms?.length ?? 0 : 0), 0) ?? 0
    const canChoose = index !== 0 && selected.available && !selected.identical && !preview.stale && !!document
    const canRestore = canChoose && preview.ready && leases.length === expected
    return (
        <>
            <div className="workspace-versions-panes border-y">
                <VersionList versions={versions} index={index} select={select} />
                <div className="flex min-h-0 min-w-0 flex-col">
                    <VersionSelect versions={versions} index={index} select={select} />
                    {!selected.available ? (
                        <p className="p-4 text-label text-muted-foreground">无法读取配置，或关联的数据源已移除。请选择其他版本。</p>
                    ) : (
                        <Tabs key={selected.revision} defaultValue="preview" className="min-h-0 flex-1 gap-0">
                            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-2 sm:px-4">
                                <h3 className="min-w-0 flex-1 truncate font-semibold" title={selected.title}>
                                    {versionName(selected.revision)} · {selected.title}
                                </h3>
                                <TabsList aria-label="版本内容">
                                    <TabsTrigger value="preview">工作台预览</TabsTrigger>
                                    <TabsTrigger value="changes">修改详情</TabsTrigger>
                                </TabsList>
                            </div>
                            <TabsContent value="preview" keepMounted className="min-h-0 min-w-0 overflow-auto overscroll-contain px-3 pb-3 sm:px-4">
                                <BlockStatusContext value={preview.register}>
                                    <VersionPreviewBoundary>
                                        <PreviewLeases value={register}>
                                            <PreviewBody preview={preview} sourceNames={sourceNames} />
                                        </PreviewLeases>
                                    </VersionPreviewBoundary>
                                </BlockStatusContext>
                            </TabsContent>
                            <TabsContent value="changes" className="min-h-0 overflow-auto overscroll-contain p-4">
                                <VersionDetails version={selected} previous={versions[index + 1]} current={index === 0} />
                            </TabsContent>
                        </Tabs>
                    )}
                </div>
            </div>
            <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 px-4 py-3">
                <p role="status" className="mr-auto w-full text-caption text-muted-foreground sm:w-auto">
                    {preview.stale ? "工作台已更新，请先读取当前版本。" :
                        !selected.available ? "此版本不可恢复。" :
                        index > 0 && selected.identical ? "与当前版本内容相同，无需恢复。" :
                        expected && !canRestore ? "脚本默认暂停。请在各组件预览脚本，也可仅恢复配置。" :
                        preview.failed ? "预览未完整加载，请检查出错的模块。" :
                        preview.layout.data?.displayColumns.length ? "恢复时会完整还原显示规则和省略的文字，自动保存为新版本，可撤销。" :
                        "恢复后自动保存为新版本，可撤销。业务数据不变。"}
                </p>
                <div className="flex flex-wrap justify-end gap-2">
                    <Button type="button" variant="outline" size="sm" onClick={onClose}>关闭</Button>
                    {expected > 0 && canChoose && <Button type="button" variant="outline" size="sm"
                        onClick={() => onRestore(selected.revision, { transformMode: "pause" })}>恢复配置并暂停脚本</Button>}
                    {preview.stale ? (
                        <Button type="button" size="sm" onClick={onRefresh}>读取当前版本</Button>
                    ) : (
                        <Button type="button" size="sm" disabled={!canRestore} onClick={() => onRestore(selected.revision,
                            expected ? { transformMode: "enable", transformLeases: leases } : undefined)}>
                            {expected ? "恢复并启用脚本" : "恢复此版本"}
                        </Button>
                    )}
                </div>
            </div>
        </>
    )
}

export function WorkspaceVersionsDialog(props: Props) {
    const { id, revision, onClose, onRefresh } = props
    const { data, error, refetch } = useQuery({
        queryKey: ["workspace-versions", browserSession.generation, id, revision],
        queryFn: ({ signal }) => getWorkspaceVersions(id, signal),
        gcTime: 0,
        networkMode: "always",
        retry: false,
        refetchOnWindowFocus: false,
    })
    const stale = data && data.revision !== revision
    return (
        <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
            <DialogContent className="workspace-versions-dialog gap-0 overflow-hidden p-0">
                <DialogHeader className="gap-1 p-4 pr-10">
                    <DialogTitle>版本历史</DialogTitle>
                    <DialogDescription className="text-label">最近 {WORKSPACE_HISTORY_LIMIT} 个历史版本 · 只读预览，按所选版本的配置查询当前数据。</DialogDescription>
                </DialogHeader>
                {error || stale ? (
                    <div className="m-auto space-y-3 p-4 text-center">
                        <p role="alert">{stale ? "工作台已在其他设备更新，请先读取当前版本。" :
                            error instanceof ApiError ? error.message : "无法读取版本历史。"}</p>
                        <Button type="button" size="sm" onClick={stale ? onRefresh : () => void refetch()}>
                            {stale ? "读取当前版本" : "重试"}
                        </Button>
                    </div>
                ) : data ? (
                    <VersionPicker {...props} versions={data.versions} />
                ) : <p role="status" className="m-auto text-muted-foreground">正在读取版本历史…</p>}
            </DialogContent>
        </Dialog>
    )
}
