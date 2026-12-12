import { useState } from "react"
import { MAX_FILE_BYTES, MAX_IMPORT_FILES } from "@shared/file-import-limits"
import type { FileSelection } from "@shared/schemas/file-import"
import type { PublicDatasource } from "@shared/schemas/datasource"
import { ApiError } from "@/services/api/http"
import { getDatasourceSchema } from "@/services/api/datasources"
import { importSourceFiles, previewFileImport } from "@/services/api/file-datasources"
import { useCreateOperation } from "../use-create-operation"

export type ExistingSource = { id: string; name: string; tableNames: string[]; revision: number }
type Choice = FileSelection & { selected: boolean }
export function useFileImport(existing: ExistingSource | undefined, onImported: (source: PublicDatasource, tableCount: number) => void) {
    const [target, setTarget] = useState(existing)
    const [customName, setCustomName] = useState<string | null>(null)
    const creation = useCreateOperation()
    const [files, setFiles] = useState<File[]>([])
    const name = customName ?? files[0]?.name.replace(/\.[^.]+$/, "").slice(0, 120) ?? ""
    const [preview, setPreview] = useState<Awaited<ReturnType<typeof previewFileImport>>>()
    const [choices, setChoices] = useState<Choice[]>([])
    const [sampleIndex, setSampleIndex] = useState<number | null>(0)
    const [busy, setBusy] = useState<"preview" | "import" | "refresh" | null>(null)
    const [error, setError] = useState("")
    const [conflict, setConflict] = useState(false)

    async function readPreview(selectedFiles: File[]) {
        setFiles(selectedFiles)
        setPreview(undefined)
        setChoices([])
        setError("")
        if (!selectedFiles.length) return
        if (selectedFiles.length > MAX_IMPORT_FILES || selectedFiles.reduce((total, file) => total + file.size, 0) > MAX_FILE_BYTES) {
            setError("每次最多选择 8 个文件，总大小最多 8 MiB。")
            return
        }
        if (selectedFiles.some((file) => !/\.(csv|xlsx)$/i.test(file.name))) {
            setError("请选择 .csv 或 .xlsx 文件。")
            return
        }

        setBusy("preview")
        try {
            const result = await previewFileImport(selectedFiles)
            setPreview(result)
            const singleTableFiles = new Set(
                selectedFiles
                    .map((_, index) => index)
                    .filter((index) => result.tables.filter((entry) => entry.fileIndex === index).length === 1),
            )
            setChoices(
                result.tables.map(({ fileIndex, sheet, table }) => ({
                    fileIndex,
                    sheet,
                    table,
                    mode: "add",
                    selected: singleTableFiles.has(fileIndex),
                })),
            )
            setSampleIndex(0)
            if (!result.tables.length) setError("文件中没有可导入的表，请检查表头和数据后重试。")
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : "读取文件失败，请重试。")
        } finally {
            setBusy(null)
        }
    }

    function changeChoice(index: number, change: Partial<Choice>) {
        setChoices((previous) => previous.map((choice, position) => (position === index ? { ...choice, ...change } : choice)))
        setError("")
    }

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
        if (!target && !name.trim()) return setError("请填写数据源名称。")
        const tables = choices
            .filter((choice) => choice.selected)
            .map(({ fileIndex, sheet, table, mode }) => ({
                fileIndex,
                sheet,
                table: table.trim(),
                mode,
            }))
        if (!tables.length) return setError("请至少勾选一张要导入的表。")
        if (tables.some((item) => !item.table)) return setError("请为每张选中的表填写或选择目标表名。")
        if (new Set(tables.map((item) => item.table.toLowerCase())).size !== tables.length) return setError("每张表需要不同的目标表名。")
        const existingNames = new Set(target?.tableNames.map((table) => table.toLowerCase()))
        if (tables.some((item) => item.mode === "add" && existingNames.has(item.table.toLowerCase()))) {
            return setError("已存在同名表。请修改表名，或明确选择「替换已有表」。")
        }
        if (tables.some((item) => item.mode === "replace" && !target?.tableNames.includes(item.table))) {
            return setError("请选择现有的目标表。")
        }
        setError("")
        setBusy("import")
        try {
            const source = await importSourceFiles(
                preview.files,
                tables,
                target ? { id: target.id, revision: target.revision } : { name: name.trim(), operationKey: creation.key({ name: name.trim(), files: preview.files, tables }) },
            )
            creation.complete()
            onImported(source, tables.length)
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : "导入失败，请重试。")
            if (target && cause instanceof ApiError && cause.code === "file_revision_conflict") setConflict(true)
        } finally {
            setBusy(null)
        }
    }

    return { target, name, setName: setCustomName, files, preview, choices, sampleIndex, setSampleIndex, busy, error, conflict, readPreview, changeChoice, refreshTarget, submit }
}
