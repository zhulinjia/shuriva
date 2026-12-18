import { useEffectEvent, useLayoutEffect, useRef, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { labelSources } from "@shared/datasource-labels"
import { datasourceListQuery } from "../queries"

export type SourceRequest = { instruction: string; modelKey: string }

export function useSourceSelection(initial: string[]) {
    const sources = useQuery(datasourceListQuery)
    const [selectedIds, setSelectedIds] = useState(initial)
    const entries = labelSources(sources.data ?? [])
    const selected = entries.filter((source) => selectedIds.includes(source.id))
    let status: string | undefined
    if (sources.fetchStatus === "paused") status = "当前离线"
    else if (sources.isError) status = "重试读取数据源"
    else if (sources.isPending) status = "正在读取数据源…"
    else if (selected.length !== selectedIds.length) status = "重新选择数据源"
    return { entries, selected, selectedIds, setSelectedIds, status, offline: sources.fetchStatus === "paused",
        changed: sources.isSuccess && selected.length !== selectedIds.length }
}

// Changing sources aborts the old turn. Consume a confirmed task only after the
// new scope is mounted, never on an ordinary picker close or directory refresh.
export function useConfirmedTask(selectedIds: string[], resume: (task: SourceRequest) => void) {
    const confirmed = useRef<(SourceRequest & { ids: string[] }) | null>(null)
    const consume = useEffectEvent(() => {
        const task = confirmed.current
        confirmed.current = null
        if (task && task.ids === selectedIds) resume(task)
    })
    useLayoutEffect(() => { consume() }, [selectedIds])

    return (task: SourceRequest, ids: string[]) => {
        confirmed.current = { ...task, ids }
    }
}
