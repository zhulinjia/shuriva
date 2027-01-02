import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet"
import { DetailFields } from "../../shared/detail-fields"
import { DisplayLabel } from "../../shared/display-label"
import { cellContent, decisionAt } from "../cells/display-page"
import type { CopyOptions } from "./copy-text"

// A local selection only displays cells already visible on this response. No key or second read is needed.
export function SelectedRow({ page, initial, linear, onClose }: {
    page: CopyOptions; initial: number; linear: boolean; onClose?: () => void
}) {
    const [index, move] = useState(initial)
    const row = page.rows[index]
    if (!row) return null
    const columns = page.columns.filter(column => !column.hidden && page.fields.includes(column.field))
    return <Sheet defaultOpen={!!onClose} onOpenChange={open => { if (open) move(initial); else onClose?.() }}>
        {!onClose && <SheetTrigger render={<Button size="xs" variant="outline" />}>查看本行详情</SheetTrigger>}
        <SheetContent className="w-full gap-0 overflow-y-auto sm:max-w-md">
            <SheetHeader className="border-b">
                <SheetTitle>本行详情</SheetTitle>
                {linear && page.rows.length > 1 && <div className="flex items-center gap-2 text-xs">
                    <Button size="xs" variant="outline" disabled={index === 0} onClick={() => move(index - 1)}>上一条</Button>
                    <span role="status">本页第 {index + 1} / {page.rows.length} 条</span>
                    <Button size="xs" variant="outline" disabled={index + 1 === page.rows.length} onClick={() => move(index + 1)}>下一条</Button>
                </div>}
            </SheetHeader>
            <div className="@container/detail p-5">
                <DetailFields items={columns} value={(field, column) => {
                    const cell = cellContent(row, column, decisionAt(page.decisions, field, index))
                    return cell.kind === "error" ? cell.message ?? "暂时无法显示" :
                        <DisplayLabel text={cell.value} appearance={cell.appearance} />
                }} />
            </div>
        </SheetContent>
    </Sheet>
}
