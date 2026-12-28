import { labelSources } from "@shared/datasource-labels"
import { isApiEngine, type PublicDatasource } from "@shared/schemas/datasource"
import { useState } from "react"
import { Database, Plus, Search } from "lucide-react"
import { EngineMark } from "@/components/datasources/engine-mark"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { useQuery, type UseQueryResult } from "@tanstack/react-query"
import { datasourceListQuery } from "../queries"
import { MAX_ASSISTANT_DATASOURCES } from "@shared/assistant-limits"
import { analyzingFields, useSourceDescriptions } from "./use-source-descriptions"
import { DescriptionStatus } from "./source-descriptions"
import { engineName } from "./source-display"

function SourceAvailability({ directory, missing, removeMissing }: {
    directory: UseQueryResult
    missing: number
    removeMissing: () => void
}) {
    return directory.fetchStatus === "paused" ? (
        <p role="status" className="text-label text-muted-foreground">
            当前离线，恢复网络后会重新核对数据源。
        </p>
    ) : directory.isFetching ? (
        <p role="status" className="text-label text-muted-foreground">
            正在核对数据源…
        </p>
    ) : directory.isError ? (
        <div role="alert" className="flex items-center gap-2 text-label text-destructive">
            数据源读取失败，已保留原选择。
            <Button type="button" size="xs" variant="outline" onClick={() => void directory.refetch()}>
                重试
            </Button>
        </div>
    ) : missing > 0 ? (
        <div role="alert" className="flex items-center gap-2 text-label">
            已选的 {missing} 个来源不在当前列表中。
            <Button type="button" size="xs" variant="outline" onClick={removeMissing}>
                移除失效选择
            </Button>
        </div>
    ) : null
}

function SourceSearch({ search, onSearch, onAdd }: {
    search: string
    onSearch: (term: string) => void
    onAdd: () => void
}) {
    return (
        <div className="flex min-w-0 items-center gap-2">
            <div className="relative min-w-0 flex-1">
                <Search
                    className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
                    aria-hidden="true"
                />
                <Input
                    value={search}
                    onChange={(event) => onSearch(event.target.value)}
                    placeholder="搜索名称或数据源类型…"
                    aria-label="搜索数据源"
                    className="bg-card pl-8"
                />
            </div>
            <Button type="button" variant="outline" className="shrink-0 bg-card" onClick={onAdd}>
                <Plus aria-hidden="true" />
                添加数据源
            </Button>
        </div>
    )
}

function PickerHeader({ task }: { task?: string }) {
    return (
        <DialogHeader className="pr-8">
            <DialogTitle>{task ? "请选择本次任务使用的数据源" : "选择工作台数据源"}</DialogTitle>
            <DialogDescription>
                {task
                    ? "确认后将使用所选数据源继续这条需求，无需再次发送。"
                    : `每次请求最多选择 ${MAX_ASSISTANT_DATASOURCES} 个来源。各模块独立查询，不会自动跨库关联。`}
            </DialogDescription>
            {task && <p className="line-clamp-2 text-label wrap-anywhere">{task}</p>}
        </DialogHeader>
    )
}

export function LiveSourcePicker({
    selectedIds,
    continueTask,
    onClose,
    onConfirm,
    onAdd,
}: {
    selectedIds: readonly string[]
    continueTask?: string
    onClose: () => void
    onConfirm: (ids: string[]) => void
    onAdd: (pendingIds: string[]) => void
}) {
    const directory = useQuery({ ...datasourceListQuery, refetchOnMount: "always" })
    const sources = labelSources(directory.data ?? [])
    const [selected, setSelected] = useState(() => [...new Set(selectedIds)])
    const atLimit = selected.length >= MAX_ASSISTANT_DATASOURCES
    const excess = selected.length - MAX_ASSISTANT_DATASOURCES
    const available = new Set(sources.map((source) => source.id))
    const retained = selected.filter((id) => available.has(id))
    const missing = selected.length - retained.length
    const ready = directory.isSuccess && directory.fetchStatus === "idle"
    const { progress } = useSourceDescriptions()
    const filling = selected.some(id => analyzingFields(progress.get(id)))
    const canConfirm = !filling && ready && !missing && selected.length > 0 && excess <= 0
    function toggle(id: string, checked: boolean) {
        setSelected((current) => {
            if (!checked) return current.filter((item) => item !== id)
            if (current.length >= MAX_ASSISTANT_DATASOURCES || current.includes(id)) return current
            return [...current, id]
        })
    }
    const [search, setSearch] = useState("")

    return (
        <Dialog
            open
            onOpenChange={(open) => {
                if (!open) onClose()
            }}
        >
            <DialogContent className="max-h-[92svh] overflow-y-auto sm:max-w-lg">
                <PickerHeader task={continueTask} />
                <SourceSearch search={search} onSearch={setSearch} onAdd={() => onAdd(selected)} />
                <SourceAvailability directory={directory} missing={missing} removeMissing={() => setSelected(retained)} />
                <SourceOptions
                    sources={sources}
                    search={search}
                    ready={ready}
                    selected={selected}
                    toggle={toggle}
                />
                {filling && <p className="text-xs text-muted-foreground" role="status">所选数据源正在分析字段并补全说明，完成或停止后即可确认。</p>}
                <DialogFooter className="flex-row flex-wrap items-center">
                    <span role="status" className="flex-1 text-label text-muted-foreground">
                        已选 {selected.length} 个{excess > 0 ? `，请至少取消 ${excess} 个。` : atLimit && "，已达上限。取消一项后可换选。"}
                    </span>
                    <Button type="button" variant="outline" size="sm" onClick={onClose}>
                        取消
                    </Button>
                    <Button
                        type="button"
                        size="sm"
                        disabled={!canConfirm}
                        onClick={() => {
                            onConfirm(selected)
                            onClose()
                        }}
                    >
                        {continueTask ? "选择并继续" : "确认选择"}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    )
}

function SourceOptions({
    sources,
    search,
    ready,
    selected,
    toggle,
}: {
    sources: readonly PublicDatasource[]
    search: string
    ready: boolean
    selected: readonly string[]
    toggle: (id: string, checked: boolean) => void
}) {
    const atLimit = selected.length >= MAX_ASSISTANT_DATASOURCES
    const filtered = sources.filter((source) =>
        `${source.name} ${engineName[source.engine]}`.toLowerCase().includes(search.trim().toLowerCase()),
    )
    return (
        <div className="grid max-h-[46svh] gap-1.5 overflow-y-auto pr-1">
            {filtered.length === 0 && ready ? (
                <div className="rounded-lg border border-dashed border-border px-4 py-8 text-center">
                    <Database className="mx-auto size-5 text-muted-foreground" aria-hidden="true" />
                    <p className="mt-2 text-label font-medium">{sources.length ? "没有找到匹配的数据源" : "还没有数据源"}</p>
                    <p className="mt-1 text-caption text-muted-foreground">
                        {sources.length ? "调整搜索词后再试。" : "连接数据库、API 或导入文件后即可创建工作台。"}
                    </p>
                </div>
            ) : (
                filtered.map((source) => {
                    const checked = selected.includes(source.id)
                    const disabled = atLimit && !checked
                    return (
                        <div key={source.id} className="grid gap-1">
                            <label
                                className={`flex items-center gap-3 rounded-lg border px-3 py-2.5 transition-colors ${disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer hover:bg-accent"} ${checked ? "border-primary/30 bg-primary/10" : "border-border bg-card"}`}
                            >
                                <Checkbox
                                    checked={checked}
                                    disabled={disabled}
                                    onCheckedChange={(value) => toggle(source.id, value)}
                                    aria-label={`选择 ${source.name}`}
                                />
                                <EngineMark engine={engineName[source.engine]} />
                                <span className="min-w-0 flex-1">
                                    <strong className="block truncate text-label font-medium">{source.name}</strong>
                                    <small className="block truncate text-caption text-muted-foreground">
                                        {engineName[source.engine]}{!isApiEngine(source.engine) && " · 只读"}
                                    </small>
                                </span>
                            </label>
                            {!isApiEngine(source.engine) && <DescriptionStatus id={source.id} />}
                        </div>
                    )
                })
            )}
        </div>
    )
}
