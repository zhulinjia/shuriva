import { Worker } from "node:worker_threads"
import type { FileUpload } from "../../../shared/schemas/file-import.js"
import { ServiceError } from "../../errors.js"
import type { ImportTable } from "./parser.js"

type ParseResult = { tables: ImportTable[]; warnings: string[] }
type WorkerReply = { result: ParseResult } | { error: string }

async function readInWorker(files: FileUpload[], preview: boolean): Promise<ParseResult> {
    const url = new URL(import.meta.url.endsWith(".ts") ? "./parser-worker.ts" : "./parser-worker.js", import.meta.url)
    const worker = new Worker(url, {
        workerData: { files, preview },
        resourceLimits: { maxOldGenerationSizeMb: 160, maxYoungGenerationSizeMb: 24 },
    })
    let timeout: NodeJS.Timeout | undefined
    try {
        return await new Promise<ParseResult>((resolve, reject) => {
            timeout = setTimeout(() => reject(new ServiceError("invalid_input", "文件解析超时，请拆分后重试。")), 15_000)
            worker.once("message", (reply: WorkerReply) => {
                if ("result" in reply) resolve(reply.result)
                else reject(new ServiceError("invalid_input", reply.error))
            })
            worker.once("error", () => reject(new ServiceError("invalid_input", "文件无法在解析限制内读取，请检查或拆分后再试。")))
            worker.once("exit", () => reject(new ServiceError("invalid_input", "文件解析已中断，请检查或拆分后再试。")))
        })
    } finally {
        clearTimeout(timeout)
        await worker.terminate()
    }
}

export class FileImportParser {
    #activeWorkers = 0

    async parse(files: FileUpload[], preview: boolean): Promise<ParseResult> {
        if (this.#activeWorkers >= 2) throw new ServiceError("rate_limited", "正在处理其他文件，请稍后重试。")
        this.#activeWorkers++
        try {
            return await readInWorker(files, preview)
        } finally {
            this.#activeWorkers--
        }
    }
}
