import { useId, useImperativeHandle, useState, type ReactNode, type Ref } from "react"
import { isApiEngine, type ApiEngine, type PublicDatasource } from "@shared/schemas/datasource"
import { ApiSourceEditor } from "./api-source-editor"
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
    dialogClose?: { request: Ref<() => void>; close: () => void }
    drawer?: { open: boolean; close: () => void }
    onDirtyChange: (dirty: boolean) => void
    onPendingChange?: (pending: boolean) => void
    onCreated: (source: PublicDatasource) => void
    onImported: (source: PublicDatasource, count: number, hasConnectionDraft: boolean) => void
}

function useSourceSetup({ drawer, dialogClose, inDialog = !!drawer, onDirtyChange, onPendingChange, onCreated, onImported }: Props) {
    const connection = useDatabaseConnection()
    const autoFillHint = useId()
    const descriptions = useSourceDescriptions()
    const [autoFill, setAutoFill] = useState(true)
    function added(source: PublicDatasource) {
        if (autoFill) void descriptions.start(source.id)
        setAutoFill(true)
    }
    const [isFile, setIsFile] = useState(false)
    const [apiEngine, setApiEngine] = useState<ApiEngine>()
    const [apiPending, setApiPending] = useState(false)
    const [apiDirty, setApiDirty] = useState(false)
    const [discardFor, setDiscardFor] = useState<string>()
    const files = useFileImport(undefined, (source, count) => {
        setIsFile(false)
        added(source)
        onImported(source, count, connection.edited)
    })
    const { add } = connection
    const pending = add.isPending || !!files.busy || apiPending
    const fileDraft = isFile && (!!files.files.length || !!files.name.trim())
    useReportDirty(apiDirty || connection.edited || (fileDraft && (!!drawer || !inDialog)), onDirtyChange)
    useReportPending(apiPending || add.isPending || files.busy === "import", onPendingChange)

    const close = drawer?.close ?? dialogClose?.close
    function requestClose() {
        if (pending) return
        if (apiDirty) setDiscardFor("close")
        else close?.()
    }
    useImperativeHandle(dialogClose?.request, () => requestClose)

    function leaveApi(next: string) {
        setDiscardFor(undefined)
        setApiDirty(false)
        if (next === "close") close?.()
        else changeType(next)
    }

    function changeType(value: string) {
        setApiEngine(isApiEngine(value) ? value : undefined)
        if (value === "file") {
            setIsFile(true)
        } else if (value === "sqlite" || value === "mysql" || value === "postgresql") {
            files.resetSelection()
            files.setName(null)
            setIsFile(false)
            connection.changeEngine(value)
        }
    }

    function savedApi(source: PublicDatasource) {
        setDiscardFor(undefined)
        setApiEngine(undefined)
        onCreated(source)
    }

    return {
        inDialog, pending, requestClose,
        apiEngine, api: { onDirty: setApiDirty, onPending: setApiPending, onSaved: savedApi },
        selector: {
            value: apiEngine ?? (isFile ? "file" : connection.engine),
            discardFor: apiDirty ? discardFor : undefined,
            onChange: (value: string) => apiDirty ? setDiscardFor(value) : changeType(value),
            keepEditing: () => setDiscardFor(undefined),
            leaveApi,
        },
        connectionForm: { connection, files, isFile, inDialog, pending, added, changeType, autoFillHint, autoFill, setAutoFill },
    }
}

type Setup = ReturnType<typeof useSourceSetup>["connectionForm"]
type Selector = ReturnType<typeof useSourceSetup>["selector"]

function SourceType({ value, discardFor, onChange, keepEditing, leaveApi, pending }: Selector & { pending: boolean }) {
    return <><label className="grid min-w-0 gap-1.5 text-sm">
        类型
        <NativeSelect className="w-full min-w-0" value={value}
            disabled={pending} onChange={event => onChange(event.target.value)}>
            <option value="sqlite">SQLite</option>
            <option value="postgresql">PostgreSQL</option>
            <option value="mysql">MySQL</option>
            <option value="file">文件（CSV / Excel）</option>
            <option value="rest">REST API</option>
            <option value="graphql">GraphQL</option>
        </NativeSelect>
    </label>
    {discardFor && <div role="status" className="flex flex-wrap items-center gap-2 text-sm">
        <span>{discardFor === "close" ? "关闭" : "切换类型"}会丢失当前接口草稿。</span>
        <Button type="button" size="sm" variant="outline" onClick={keepEditing}>继续编辑</Button>
        <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => leaveApi(discardFor)}>
            {discardFor === "close" ? "放弃并关闭" : "放弃并切换"}
        </Button>
    </div>}</>
}

function SourceActions({ setup, drawer }: { setup: Setup; drawer: Props["drawer"] }) {
    const { files, connection, pending, changeType, autoFillHint, autoFill, setAutoFill, inDialog, isFile } = setup
    const { add } = connection
    const error = isFile ? files.error : add.isError && apiErrorMessage(add.error, "连接失败，请检查配置和数据库的只读权限。")
    return (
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
    )
}

function ConnectionForm({ setup, drawer, onCreated, selector }: Pick<Props, "drawer" | "onCreated"> & {
    setup: Setup
    selector: ReactNode
}) {
    const { files, connection, pending, added, inDialog, isFile } = setup
    const { add } = connection
    return (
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
                    {selector}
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
            <SourceActions setup={setup} drawer={drawer} />
        </form>
    )
}

export function AddSourceForm(props: Props) {
    const { drawer, onCreated } = props
    const { inDialog, pending, requestClose, connectionForm, apiEngine, api, selector } = useSourceSetup(props)
    const typeSelector = <SourceType {...selector} pending={pending} />
    const form = apiEngine ? (
        <ApiSourceEditor key={apiEngine} {...api} engine={apiEngine} selector={typeSelector} />
    ) : <ConnectionForm setup={connectionForm} selector={typeSelector} drawer={drawer} onCreated={onCreated} />
    // Keep connection and file state in this component even when the drawer is closed.
    if (drawer) return <Sheet open={drawer.open} onOpenChange={open => { if (!open) requestClose() }}>
        <SheetContent showCloseButton={!pending} className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-xl">
            <SheetHeader className="border-b pr-12">
                <SheetTitle>添加数据源</SheetTitle>
                <SheetDescription className="text-xs">连接数据库或 API，或导入 CSV、Excel 文件。</SheetDescription>
            </SheetHeader>
            {form}
        </SheetContent>
    </Sheet>
    if (inDialog) return form
    return <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6"><div className="mx-auto max-w-xl">{form}</div></div>
}
