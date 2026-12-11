import { z } from "zod"
import { countDisplayDefinitions } from "../../../src/shared/count-displays/registry.js"
import type { WorkspaceToolDefinition } from "./types.js"

const inputSchema = z
    .object({
        category: z.enum(["query", "component", "interaction"]).optional().describe("可选。只查看查询、组件或交互的一类能力。"),
    })
    .strict()

const capabilities = {
    query: {
        modes: ["single_table_rows", "single_table_count"],
        operators: ["eq", "ne", "gt", "gte", "lt", "lte", "contains"],
        features: ["field_projection", "fixed_filters", "sorting", "pagination"],
    },
    component: {
        table: "展示绑定查询的记录。支持排序和分页。",
        detail: "默认展示绑定查询的首条记录。第二版可通过行绑定打开所选记录。",
        metric: "展示首条记录的一个字段值。无分组和聚合。",
        count: {
            description: "统计全部匹配记录。卡片 filters 仅限定自身统计范围；filtersFrom 可复用同一查询的表格筛选控件，两者同时生效。",
            displays: countDisplayDefinitions.map(({ type, description }) => ({ type, description })),
        },
        placeholder: "说明未支持的能力，无数据绑定。",
    },
    interaction: {
        minimumDocumentVersion: 2,
        controls: {
            contains: ["text"],
            eq: ["text", "integer", "number", "boolean", "date"],
            range: ["integer", "number", "date"],
        },
        rowDetail: "使用已投影的单列整数或文本主键打开同一数据源与同一张表的详情。",
    },
}

export const listWorkspaceCapabilities = {
    name: "list_workspace_capabilities",
    description: "查看当前可执行的工作台版本、查询、界面组件和用户交互。可按类别缩小结果。",
    inputSchema,
    execute({ category }) {
        return {
            ok: true,
            data: { versions: [1, 2], capabilities: category ? { [category]: capabilities[category] } : capabilities },
        }
    },
} satisfies WorkspaceToolDefinition<"list_workspace_capabilities", typeof inputSchema, unknown>
