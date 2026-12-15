import { randomUUID } from "node:crypto"
import { FileImportParser } from "./file-import-parser.js"
import { ServiceError } from "../../errors.js"
import type { DatasourceCatalog } from "../catalog.js"
import type { MetadataStore } from "../metadata-store.js"
import type { CreateFileSourceInput, FileImportPreview, FileUpload, ImportedFileSource, UpdateFileSourceInput } from "../../../shared/schemas/file-import.js"
import type { FileSnapshots } from "./snapshot.js"
import type { CreateOperation } from "../../create-operation.js"
import type { WorkspaceReferences } from "../contracts.js"

type FileCatalog = Pick<DatasourceCatalog, "write" | "insert" | "getPublic">
type ImportMetadata = Pick<MetadataStore, "read">
type ImportSnapshots = Pick<FileSnapshots, "prepare" | "remove" | "revision">

export class FileImportService {
    readonly #catalog: FileCatalog
    readonly #metadata: ImportMetadata
    readonly #snapshots: ImportSnapshots
    readonly #references: Pick<WorkspaceReferences, "lookupAliases">
    readonly #parser = new FileImportParser()

    constructor(
        catalog: FileCatalog,
        metadata: ImportMetadata,
        snapshots: ImportSnapshots,
        references: Pick<WorkspaceReferences, "lookupAliases">,
    ) {
        this.#catalog = catalog
        this.#metadata = metadata
        this.#snapshots = snapshots
        this.#references = references
    }

    async preview(files: FileUpload[]): Promise<FileImportPreview> {
        const result = await this.#parser.parse(files, true)
        const labels = { TEXT: "text", INTEGER: "integer", REAL: "number", "": "unknown" } as const
        return {
            tables: result.tables.map(({ types, ...table }) => ({ ...table, columnTypes: types.map((type) => labels[type]) })),
            warnings: result.warnings,
        }
    }

    async create(input: CreateFileSourceInput, operation?: CreateOperation, assertCurrent?: () => void): Promise<ImportedFileSource> {
        if (input.tables.some((table) => table.mode !== "add")) throw new ServiceError("invalid_input", "新数据源只能添加表。")
        const result = await this.#parser.parse(input.files, false)
        assertCurrent?.()
        const id = randomUUID()
        const source = { id, name: input.name, engine: "file" as const }
        const staged = await this.#snapshots.prepare(id, result.tables, input.tables, 0, [])
        let published = false
        try {
            return this.#catalog.write(() => {
                assertCurrent?.()
                const replay = operation?.replay<ImportedFileSource>()
                if (replay) return replay
                staged.publish()
                published = true
                this.#catalog.insert({ ...source, config: {} })
                const imported = { ...source, fileRevision: 1 }
                return operation?.complete(imported) ?? imported
            })
        } catch (error) {
            if (published) this.#snapshots.remove(id)
            throw error
        } finally {
            staged.discard()
        }
    }

    async update(id: string, input: UpdateFileSourceInput, assertCurrent?: () => void): Promise<ImportedFileSource> {
        const source = this.#catalog.getPublic(id)
        if (source?.engine !== "file") throw new ServiceError("not_found", "文件数据源不存在。")
        const result = await this.#parser.parse(input.files, false)
        assertCurrent?.()
        const preferences = this.#metadata.read(id)
        const staged = await this.#snapshots.prepare(id, result.tables, input.tables, input.revision, preferences.relations)
        try {
            return this.#catalog.write(() => {
                assertCurrent?.()
                if (!this.#catalog.getPublic(id)) throw new ServiceError("not_found", "文件数据源不存在。")
                if (this.#snapshots.revision(id) !== input.revision || this.#metadata.read(id).revision !== preferences.revision)
                    throw new ServiceError("conflict", "文件数据源已更新，请读取最新结构后重试。", "file_revision_conflict")
                const replacing = input.tables.filter((selection) => selection.mode === "replace")
                const aliases = replacing.length ? this.#references.lookupAliases(id) : []
                for (const selection of replacing) {
                    const table = result.tables.find((item) => item.fileIndex === selection.fileIndex && item.sheet === selection.sheet)!
                    const columns = new Set(table.columns.map((name) => name.toLowerCase()))
                    const conflict = aliases.find(
                        ({ tableName, alias }) => tableName === selection.table && columns.has(alias.toLowerCase()),
                    )
                    if (conflict)
                        throw new ServiceError(
                            "conflict",
                            `「${selection.table}」中的新列与已保存工作台的输出别名「${conflict.alias}」重名，请调整表头。`,
                        )
                }
                staged.publish()
                return { ...source, engine: "file", fileRevision: input.revision + 1 }
            })
        } finally {
            staged.discard()
        }
    }
}
