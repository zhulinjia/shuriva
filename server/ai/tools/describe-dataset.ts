import { datasetParameters, describeDatasetInputSchema } from "../schemas/workspace-tool-input.js"
import { controlField } from "../../datasources/field-capabilities.js"
import type { WorkspaceToolContext, WorkspaceToolDefinition } from "./types.js"
import { bindingIssue } from "./diagnostic.js"
import { fitPage, pageLimit, pageStatus } from "./catalog-page.js"
import { apiInspection } from "../api-inspection.js"

export const datasetPageSize = 40

export const describeDataset = {
    name: "describe_dataset",
    description: "从 directory 选表。分页查授权字段、说明、关系和接口能力。精简页可按 field 补查完整字段。字段与关系分别按返回游标续读。",
    inputSchema: describeDatasetInputSchema,
    forStep: ({ defaults }) => ({ outline: datasetParameters(describeDatasetInputSchema, defaults) }),
    execute({ sourceId, tableName, field, search, compact, cursor = 0, relationCursor },
        { getDataset, recordPage, inspectionTarget, remainingBytes = Infinity }:
            Pick<WorkspaceToolContext, "getDataset" | "recordPage" | "inspectionTarget" | "remainingBytes">) {
        const dataset = getDataset(sourceId, tableName)
        if (!dataset) return bindingIssue(["tableName"], "请使用当前来源已授权目录中的表名或接口标识。", "dataset", true)
        const { api } = dataset
        const keyword = search?.toLowerCase()
        const matches = dataset.columns.filter(column => (!field || column.name === field) &&
            (!keyword || column.name.toLowerCase().includes(keyword) || column.description?.toLowerCase().includes(keyword)))
        const available = matches.slice(cursor, cursor + datasetPageSize).map((column) => {
            const capability = !compact ? controlField(column.type, dataset.engine) : undefined
            const inspection = !compact && !api && inspectionTarget?.(sourceId, tableName, column.name, true)
            return {
                name: column.name,
                type: column.type,
                valueType: capability?.valueType,
                ...(!compact && { controlOperators: capability?.operators ?? [] }),
                ...inspection,
                nullable: compact ? undefined : column.nullable,
                description: compact ? undefined : column.description?.slice(0, 350),
            }
        })
        // An explicit zero resumes relationships when no edge fit beside the
        // first column page. Without a relationship cursor, prioritize columns.
        const start = relationCursor ?? 0
        const related = dataset.relations.slice(start, start + 8)
        const data = fitPage(available.length + related.length, remainingBytes, count => {
            const size = relationCursor !== undefined ? Math.max(0, count - related.length) : Math.min(count, available.length)
            const columns = available.slice(0, size)
            const relations = related.slice(0, count - size)
            const relationPage = pageStatus(dataset.relations.length, relations.length, relationCursor)
            return {
                sourceId,
                name: dataset.name,
                engine: dataset.engine,
                kind: api ? dataset.engine : dataset.kind,
                // Project capabilities explicitly. Binding revisions and raw input choices stay server-side.
                ...(api && { api: {
                    inspection: apiInspection,
                    dialect: "sqlite",
                    inputs: api.inputs.map(({ key, label, type, required, list }) => ({
                        key, label: label?.slice(0, 48), type, required: !!required, ...(list && { list }),
                    })),
                    pagination: api.pagination, total: api.total, automatic: api.automatic,
                    sort: api.sort.filter(key => columns.some(c => c.name === key)),
                } }),
                description: dataset.description?.slice(0, 350),
                columns,
                ...pageStatus(matches.length, columns.length, cursor),
                primaryKey: dataset.primaryKey,
                rowKeyField: dataset.rowKeyField,
                relations: relations.map(({ description, ...relation }) => ({
                    ...relation,
                    description: description?.slice(0, 200),
                })),
                relationPage,
                relationsTruncated: !relationPage.complete,
                nextRelationCursor: relationPage.nextCursor,
                warnings: dataset.warnings,
            }
        })
        if (!data) return pageLimit()
        // Register references for the returned page only. The preview and the
        // issued references have identical wire lengths and permission checks.
        if (!compact && !api && inspectionTarget) {
            for (const column of data.columns) {
                if (column.targetRef) Object.assign(column, inspectionTarget(sourceId, tableName, column.name, false))
            }
        }
        recordPage?.(sourceId, tableName, data.columns.map(({ name }) => name), related.slice(0, data.relations.length))
        return { ok: true, data }
    },
} satisfies WorkspaceToolDefinition<"describe_dataset", typeof describeDatasetInputSchema, unknown>
