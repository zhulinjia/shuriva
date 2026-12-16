import { useId, useState } from "react"
import type { PublicDatasource } from "@shared/schemas/datasource"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { useSourceDescriptions } from "./use-source-descriptions"
import { Input } from "@/components/ui/input"
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from "@/components/ui/sheet"
import { NativeSelect } from "@/components/ui/native-select"
import { apiErrorMessage } from "@/services/api/http"
import { useReportDirty, useReportPending } from "../use-report-dirty"
import { DatabaseConnectionFields } from "./database-connection-form"
import { useDatabaseConnection } from "./use-database-connection"
import { FileImportFields } from "./file-import-dialog"
import { useFileImport } from "./use-file-import"

type Props = {
    inDialog?: boolean
    drawer?: { open: boolean; close: () => void }
    onDirtyChange: (dirty: boolean) => void
    onPendingChange?: (pending: boolean) => void
    onCreated: (source: PublicDatasource) => void
    onImported: (source: PublicDatasource, count: number, hasConnectionDraft: boolean) => void
}

export function AddSourceForm({ drawer, inDialog = !!drawer, onDirtyChange, onPendingChange, onCreated, onImported }: Props) {
    const connection = useDatabaseConnection()
    const autoFillHint = useId()
    const descriptions = useSourceDescriptions()
    const [autoFill, setAutoFill] = useState(true)
    function added(source: PublicDatasource) {
        if (autoFill) void descriptions.start(source.id)
        setAutoFill(true)
    }
    const [isFile, setIsFile] = useState(false)
    const files = useFileImport(undefined, (source, count) => {
        setIsFile(false)
        added(source)
        onImported(source, count, connection.edited)
    })
    const { add } = connection
    const pending = add.isPending || !!files.busy
    const fileDraft = isFile && (!!files.files.length || !!files.name.trim())
    useReportDirty(connection.edited || (fileDraft && (!!drawer || !inDialog)), onDirtyChange)
    useReportPending(add.isPending || files.busy === "import", onPendingChange)

    function changeType(value: string) {
        if (value === "file") {
            setIsFile(true)
        } else if (value === "sqlite" || value === "mysql" || value === "postgresql") {
            files.resetSelection()
            files.setName(null)
            setIsFile(false)
            connection.changeEngine(value)
        }
    }

    const error = isFile ? files.error : add.isError && apiErrorMessage(add.error, "连接失败，请检查配置和数据库的只读权限。")
    const form = (
        <form
            aria-label="添加数据源"
            className={
                inDialog ? "grid min-h-0 min-w-0 grid-rows-[minmax(0,1fr)_auto]" : "min-w-0 self-start rounded-lg border bg-card p-5"
            }
            onSubmit={(event) => {
                event.preventDefault()
                if (!pending && !isFile) add.mutate(undefined, { onSuccess(source) {
                    added(source)
                    onCreated(source)
                } })
            }}
        >
            <div className={inDialog ? "@container overflow-y-auto overscroll-contain px-4 py-3 sm:px-5 sm:py-4" : "@container"}>
                <fieldset
                    disabled={pending}
                    className={
                        isFile
                            ? "grid min-w-0 grid-cols-1 gap-3 @min-[300px]:grid-cols-[minmax(0,1fr)_minmax(11rem,1fr)]"
                            : "grid min-w-0 grid-cols-1 gap-3 @min-[280px]:grid-cols-2"
                    }
                >
                    {!inDialog && <h2 className="col-span-full font-medium">添加数据源</h2>}
                    <label className="grid min-w-0 gap-1.5 text-sm">
                        {isFile ? "数据源名称" : "名称"}
                        <Input
                            placeholder={isFile ? "默认使用文件名" : "如 订单库"}
                            value={isFile ? files.name : connection.name}
                            maxLength={120}
                            onChange={(event) => (isFile ? files.setName(event.target.value) : connection.setName(event.target.value))}
                            onBlur={() => {
                                if (isFile && !files.name.trim()) files.setName(null)
                            }}
                            required={!isFile}
                        />
                    </label>
                    <label className="grid min-w-0 gap-1.5 text-sm">
                        类型
                        <NativeSelect
                            className="w-full min-w-0"
                            value={isFile ? "file" : connection.engine}
                            onChange={(event) => changeType(event.target.value)}
                        >
                            <option value="sqlite">SQLite</option>
                            <option value="postgresql">PostgreSQL</option>
                            <option value="mysql">MySQL</option>
                            <option value="file">文件（CSV / Excel）</option>
                        </NativeSelect>
                    </label>
                    {isFile ? (
                        <div className="col-span-full min-w-0 space-y-3">
                            <p className="text-xs leading-relaxed text-muted-foreground">
                                可同时选择 UTF-8 CSV 和 Excel（.xlsx），上传到当前实例预览。每批最多 8 个文件，共 8 MiB。
                            </p>
                            <FileImportFields state={files} />
                        </div>
                    ) : (
                        <DatabaseConnectionFields connection={connection} />
                    )}
                </fieldset>
            </div>
            <div className={inDialog ? "grid gap-2 border-t px-4 py-3 sm:px-5" : "mt-3 grid gap-2"}>
                <div className="space-y-0.5">
                    <label className="flex cursor-pointer items-center gap-2 text-sm">
                        <Checkbox checked={autoFill} disabled={pending} onCheckedChange={setAutoFill}
                            aria-describedby={autoFillHint} aria-label="AI 自动补全表和字段说明" />
                        AI 自动补全表和字段说明
                    </label>
                    <p id={autoFillHint} className="pl-6 text-xs leading-relaxed text-muted-foreground">
                        仅向默认模型发送已授权的表名、字段名和类型。按批保存，可能消耗模型额度。
                    </p>
                </div>
                {error && (
                    <p role="alert" className="max-h-[20dvh] overflow-y-auto text-sm wrap-anywhere text-destructive">
                        {error}
                    </p>
                )}
                {inDialog && !drawer && !isFile && add.isSuccess && (
                    <p role="status" className="text-sm text-green-700">
                        连接已添加。
                    </p>
                )}
                {isFile ? (
                    <div className="flex gap-2">
                        <Button type="button" variant="outline" disabled={pending} onClick={() => changeType(connection.engine)}>
                            取消
                        </Button>
                        <Button type="button" className="flex-1" disabled={pending} onClick={files.submit}>
                            {files.busy === "preview" ? "正在读取预览…" : files.busy === "import" ? "正在导入…" : "确认导入"}
                        </Button>
                    </div>
                ) : (
                    <Button type="submit" disabled={pending}>
                        {add.isPending ? "正在连接…" : "测试并添加"}
                    </Button>
                )}
            </div>
        </form>
    )
    // Keep connection and file state in this component even when the drawer is closed.
    if (drawer) return <Sheet open={drawer.open} onOpenChange={open => { if (!open && !pending) drawer.close() }}>
        <SheetContent showCloseButton={!pending} className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-xl">
            <SheetHeader className="border-b pr-12">
                <SheetTitle>添加数据源</SheetTitle>
                <SheetDescription className="text-xs">连接数据库或导入 CSV、Excel 文件。添加后可在列表中查看结构。</SheetDescription>
            </SheetHeader>
            {form}
        </SheetContent>
    </Sheet>
    if (inDialog) return form
    return <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6"><div className="mx-auto max-w-xl">{form}</div></div>
}
