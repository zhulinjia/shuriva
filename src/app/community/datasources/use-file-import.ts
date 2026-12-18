import { useState } from "react"
import { MAX_FILE_BYTES, MAX_IMPORT_FILES } from "@shared/file-import-limits"
import type { FileSelection, ImportTablePreview } from "@shared/schemas/file-import"
import type { PublicDatasource } from "@shared/schemas/datasource"
import { ApiError } from "@/services/api/http"
import { getDatasourceSchema } from "@/services/api/datasources"
import { importSourceFiles, previewFileImport } from "@/services/api/file-datasources"
import { useCreateOperation } from "../use-create-operation"

export type ExistingSource = { id: string; name: string; tableNames: string[]; revision: number }
export type ImportTableChoice = FileSelection & { selected: boolean }

function initialTableChoices(selectedFiles: File[], tables: ImportTablePreview[]): ImportTableChoice[] {
    const singleTableFiles = new Set(
        selectedFiles.map((_, index) => index).filter((index) => tables.filter((entry) => entry.fileIndex === index).length === 1),
    )
    return tables.map(({ fileIndex, sheet, table }) => ({
        fileIndex,
        sheet,
        table,
        mode: "add",
        selected: singleTableFiles.has(fileIndex),
    }))
}

function selectedTables(choices: ImportTableChoice[], target?: ExistingSource): FileSelection[] | string {
    const tables = choices
        .filter((choice) => choice.selected)
        .map(({ fileIndex, sheet, table, mode }) => ({
            fileIndex,
            sheet,
            table: table.trim(),
            mode,
        }))
    if (!tables.length) return "请至少勾选一张要导入的表。"
    if (tables.some((item) => !item.table)) return "请为每张选中的表填写或选择目标表名。"
    if (new Set(tables.map((item) => item.table.toLowerCase())).size !== tables.length) return "每张表需要不同的目标表名。"
    const existingNames = new Set(target?.tableNames.map((table) => table.toLowerCase()))
    if (tables.some((item) => item.mode === "add" && existingNames.has(item.table.toLowerCase()))) {
        return "已存在同名表。请修改表名，或明确选择「替换已有表」。"
    }
    if (tables.some((item) => item.mode === "replace" && !target?.tableNames.includes(item.table))) {
        return "请选择现有的目标表。"
    }
    return tables
}

function fileSelectionError(files: File[]) {
    if (files.length > MAX_IMPORT_FILES || files.reduce((total, file) => total + file.size, 0) > MAX_FILE_BYTES) {
        return "每次最多选择 8 个文件，总大小最多 8 MiB。"
    }
    if (files.some((file) => !/\.(csv|xlsx)$/i.test(file.name))) return "请选择 .csv 或 .xlsx 文件。"
}

function defaultSourceName(file?: File) {
    return (file?.name ?? "")
        .replace(/\.[^.]+$/, "")
        .trim()
        .slice(0, 120)
}

type Busy = "preview" | "import" | "refresh" | null

function useFileSelection(setBusy: (value: Busy) => void, setError: (message: string) => void) {
    const [files, setFiles] = useState<File[]>([])
    const [preview, setPreview] = useState<Awaited<ReturnType<typeof previewFileImport>>>()
    const [choices, setChoices] = useState<ImportTableChoice[]>([])
    const [sampleIndex, setSampleIndex] = useState<number | null>(0)

    function resetSelection() {
        setFiles([])
        setPreview(undefined)
        setChoices([])
        setSampleIndex(0)
        setError("")
    }

    async function readPreview(selectedFiles: File[]) {
        resetSelection()
        if (!selectedFiles.length) return
        const problem = fileSelectionError(selectedFiles)
        if (problem) return setError(problem)
        setFiles(selectedFiles)
        setBusy("preview")
        try {
            const result = await previewFileImport(selectedFiles)
            setPreview(result)
            setChoices(initialTableChoices(selectedFiles, result.tables))
            if (!result.tables.length) setError("文件中没有可导入的表，请检查表头和数据后重试。")
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : "读取文件失败，请重试。")
        } finally {
            setBusy(null)
        }
    }

    function changeChoice(index: number, change: Partial<ImportTableChoice>) {
        setChoices((previous) => previous.map((choice, position) => (position === index ? { ...choice, ...change } : choice)))
        setError("")
    }

    return { resetSelection, files, preview, choices, sampleIndex, setSampleIndex, readPreview, changeChoice }
}

export function useFileImport(existing: ExistingSource | undefined, onImported: (source: PublicDatasource, tableCount: number) => void) {
    const [target, setTarget] = useState(existing)
    const [customName, setCustomName] = useState<string | null>(null)
    const creation = useCreateOperation()
    const [busy, setBusy] = useState<Busy>(null)
    const [error, setError] = useState("")
    const [conflict, setConflict] = useState(false)
    const selection = useFileSelection(setBusy, setError)
    const { files, preview, choices, readPreview, resetSelection } = selection
    const defaultName = defaultSourceName(files[0])
    const name = customName ?? defaultName

    async function refreshTarget() {
        if (!target) return
        setBusy("refresh")
        try {
            const schema = await getDatasourceSchema(target.id)
            if (schema.fileRevision === undefined) throw new Error("无法读取文件版本，请重新打开数据源。")
            setTarget({ ...target, revision: schema.fileRevision, tableNames: schema.tables.map((table) => table.name) })
            setConflict(false)
            setError("已读取最新版本，请核对目标表后再次导入。")
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : "读取最新结构失败，请重试。")
        } finally {
            setBusy(null)
        }
    }

    async function submit() {
        if (!preview) {
            if (files.length) await readPreview(files)
            else setError("请先选择要导入的 CSV 或 Excel 文件。")
            return
        }
        const sourceName = name.trim() || defaultName
        if (!target && !sourceName) return setError("请填写数据源名称。")
        const tables = selectedTables(choices, target)
        if (typeof tables === "string") return setError(tables)
        setError("")
        setBusy("import")
        try {
            const source = await importSourceFiles(
                preview.files,
                tables,
                target
                    ? { id: target.id, revision: target.revision }
                    : { name: sourceName, operationKey: creation.key({ name: sourceName, files: preview.files, tables }) },
            )
            creation.complete()
            if (!target) {
                resetSelection()
                setCustomName(null)
            }
            onImported(source, tables.length)
        } catch (cause) {
            if (!target) creation.failed(cause)
            setError(cause instanceof Error ? cause.message : "导入失败，请重试。")
            if (target && cause instanceof ApiError && cause.code === "file_revision_conflict") setConflict(true)
        } finally {
            setBusy(null)
        }
    }

    return {
        target,
        name,
        setName: setCustomName,
        ...selection,
        busy,
        error,
        conflict,
        refreshTarget,
        submit,
    }
}
