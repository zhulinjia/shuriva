import { hasDisplayOverride, recordKey } from "./record-key"
import type { ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { isSelectableParentKey, type WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import type { Controls } from "../shared/control-values"
import type { BlockConfig } from "../shared/types"

export type RelatedRows = {
    keyField: string
    keyType: "text" | "integer"
    selected?: string | number
    select: (parent?: WorkspaceRuntimeParams["parent"]) => void
}

export function RowActions({ row, relatedRows, controls, detailField, onDetail, children, component, hideKey }: {
    row: WorkspaceQueryRow
    hideKey: boolean
    component: BlockConfig<"table">
    relatedRows?: RelatedRows
    controls: Controls
    detailField?: string
    children?: ReactNode
    onDetail: (key: string | number, trigger: HTMLButtonElement) => void
}) {
    const value = recordKey(row, relatedRows?.keyField)
    const parentKey = isSelectableParentKey(value) && typeof value === (relatedRows?.keyType === "integer" ? "number" : "string")
        ? value : undefined
    const detailKey = recordKey(row, detailField)
    const active = relatedRows?.selected === parentKey
    return (
        <div className="flex min-w-0 flex-wrap items-center gap-1">
            {relatedRows && parentKey !== undefined && (
                <Button
                    type="button"
                    size="sm"
                    variant={active ? "secondary" : "outline"}
                    aria-label={hideKey || hasDisplayOverride(component, relatedRows.keyField) ? "查看关联记录" : `查看关联记录：${parentKey}`}
                    aria-pressed={active}
                    onClick={() => relatedRows.select(active ? undefined : { key: parentKey, controls })}
                >
                    {active ? "收起关联" : "查看关联"}
                </Button>
            )}
            {detailKey !== undefined && (
                <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-haspopup="dialog"
                    aria-label={hideKey || hasDisplayOverride(component, detailField) ? "查看详情" : `查看详情：${detailKey}`}
                    onClick={(event) => onDetail(detailKey, event.currentTarget)}
                >
                    查看详情
                </Button>
            )}
            {children}
            {((relatedRows && parentKey === undefined) || (detailField && detailKey === undefined)) && (
                <span className="text-muted-foreground">记录标识不可用</span>
            )}
        </div>
    )
}
