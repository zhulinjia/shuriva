import type {
    CreateFileSourceInput,
    FileRelationMapping,
    FileSelection,
    FileUpload,
    PreviewFileImportInput,
    UpdateFileSourceInput,
} from "@shared/schemas/file-import"
import { fileImportPreviewSchema, fileRelationStatsSchema, importedFileSourceSchema } from "@shared/schemas/file-import"
import { api } from "./http"

const previewResponse = { schema: fileImportPreviewSchema, message: "服务端返回了无效的文件预览。" }
const sourceResponse = { schema: importedFileSourceSchema, message: "服务端返回了无效的文件数据源。" }
const statsResponse = { schema: fileRelationStatsSchema, message: "服务端返回了无效的文件关系预览。" }

function encodeFile(file: File): Promise<FileUpload> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onerror = () => reject(new Error("文件读取失败，请重新选择。"))
        reader.onload = () => {
            const dataUrl = String(reader.result)
            resolve({ name: file.name, content: dataUrl.slice(dataUrl.indexOf(",") + 1) })
        }
        reader.readAsDataURL(file)
    })
}

export async function previewFileImport(files: File[]) {
    const upload = await Promise.all(files.map(encodeFile))
    const preview = await api("/file-import/preview", {
        method: "POST",
        body: { files: upload } satisfies PreviewFileImportInput,
        response: previewResponse,
    })
    return { files: upload, ...preview }
}

export function importSourceFiles(
    files: FileUpload[],
    tables: FileSelection[],
    target: { id: string; revision: number } | { name: string; operationKey: string },
) {
    if ("id" in target) {
        return api(`/datasources/${encodeURIComponent(target.id)}/file-import`, {
            method: "POST",
            body: { files, tables, revision: target.revision } satisfies UpdateFileSourceInput,
            response: sourceResponse,
        })
    }
    return api("/file-import", {
        method: "POST",
        headers: { "Idempotency-Key": target.operationKey },
        body: { files, tables, name: target.name } satisfies CreateFileSourceInput,
        response: sourceResponse,
    })
}

export function previewFileRelation(sourceId: string, relation: FileRelationMapping) {
    return api(`/datasources/${encodeURIComponent(sourceId)}/file-relations/preview`, { method: "POST", body: relation, response: statsResponse })
}
