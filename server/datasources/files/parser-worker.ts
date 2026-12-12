import { parentPort, workerData } from "node:worker_threads"
import type { FileUpload } from "../../../shared/schemas/file-import.js"
import { parseFiles } from "./parser.js"
import { ServiceError } from "../../errors.js"

const job = workerData as { files: FileUpload[]; preview: boolean }
try {
    const result = await parseFiles(job.files, job.preview)
    parentPort?.postMessage({ result })
} catch (error) {
    parentPort?.postMessage({ error: error instanceof ServiceError ? error.message : "文件无法读取，请检查格式和大小。" })
}
