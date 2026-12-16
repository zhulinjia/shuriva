import { useState } from "react"
import { ShieldCheck } from "lucide-react"
import { hasAccessPolicy, type TableDefault } from "@shared/schemas/source-access"
import { Button } from "@/components/ui/button"
import { PolicyDrawer } from "./field-settings"
import { selectStyle, type SourceSettings } from "./source-settings-types"

type Props = Pick<SourceSettings, "current" | "preferences" | "change"> & { file: boolean; disabled: boolean }

export function SourceDefaults({ disabled, ...props }: Props) {
    const [open, setOpen] = useState(false)
    return <>
        <Button size="sm" variant="ghost" title="默认权限" aria-label="默认权限" disabled={disabled}
            onClick={() => setOpen(true)}>
            <ShieldCheck aria-hidden /><span className="hidden sm:inline">默认权限</span>
        </Button>
        {open && <DefaultSettings {...props} disabled={disabled} close={() => setOpen(false)} />}
    </>
}

function DefaultSettings({ current, preferences, change, file, disabled, close }: Props & { close: () => void }) {
    const { access } = preferences
    const initial = file && access?.tableDefault !== "blocked" ? "query" : access?.tableDefault ?? "request"
    const [mode, setMode] = useState<TableDefault>(initial)
    const [allowExport, setExport] = useState(access?.exportDefault !== false)
    const dirty = mode !== initial || allowExport !== (access?.exportDefault !== false)
    const exceptions = access?.tables.filter(t => t.visible !== false && t.read !== false &&
        (mode === "blocked" ? t.read === true : mode === "query" && !file && (t.insert || t.update || t.delete))) ?? []
    function apply() {
        change(previous => {
            const next = { tables: [], ...previous.access }
            const saved = current.preferences.access
            if (mode === (file ? "query" : "request") && !saved?.tableDefault) delete next.tableDefault
            else if (mode !== initial) next.tableDefault = mode
            if (allowExport && saved?.exportDefault === true) next.exportDefault = true
            else if (allowExport) delete next.exportDefault
            else next.exportDefault = false
            // Clearing the final export veto must not implicitly reopen views and generated columns.
            const retainPolicy = hasAccessPolicy(saved) && !hasAccessPolicy(next)
            return { ...previous, access: retainPolicy ? { tables: [], tableDefault: mode } : next }
        })
        close()
    }
    return <PolicyDrawer title="数据源默认权限" description="适用于本数据源中沿用默认访问的表，包括今后新增的表。"
        version={JSON.stringify([current.preferences.revision, current.fileRevision, current.catalog?.version])}
        apply={apply} close={close} disabled={disabled || !dirty}>
        <div className="space-y-2">
            <label className="grid gap-2 font-medium">数据源默认访问
                <select className={selectStyle} value={mode} aria-label="数据源默认访问"
                    onChange={e => setMode(e.target.value as TableDefault)}>
                    <option value="query">仅查询</option>
                    {!file && <option value="request">可申请写入</option>}
                    <option value="blocked">禁止访问</option>
                </select>
            </label>
            <p className="text-xs leading-5 text-muted-foreground">
                {mode === "request" ? "允许查询和发起写入申请，每次执行仍需单独授权。" :
                    mode === "query" ? "允许查询，不能发起写入申请。" : "默认关闭读取、AI 使用和写入申请。"}
                已单独指定的表权限优先。
            </p>
            {!!exceptions.length && <details className="text-xs leading-5 text-warning">
                <summary className="cursor-pointer">{exceptions.length} 张表已单独允许{mode === "blocked" ? "读取" : "申请写入"}</summary>
                <p className="wrap-anywhere">{exceptions.map(t => t.name).join("、")}</p>
            </details>}
        </div>
        <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-0.5 size-4 accent-primary" aria-label="允许导出"
                checked={allowExport} onChange={e => setExport(e.target.checked)} />
            <span>允许导出<span className="block text-xs leading-5 text-muted-foreground">
                关闭后所有表都无法导出。重新开启仍受表和字段限制。
            </span></span>
        </label>
        {!hasAccessPolicy(access) && dirty && <p className="text-xs leading-5 text-warning">
            首次设置权限后，视图和生成列需单独授权，分区父表暂停读取。
        </p>}
    </PolicyDrawer>
}
