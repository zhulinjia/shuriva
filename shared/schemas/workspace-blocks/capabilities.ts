import { countDisplayDefinitions } from "../../count-displays/registry.js"
import type { WorkspaceDocument } from "../workspace.js"
import { tableColumnFormats } from "./table.js"

type BlockType = WorkspaceDocument["components"][number]["type"]
type CountCapability = { description: string; displays: { type: string; description: string }[] }

export const workspaceBlockCapabilities = {
    table: `展示绑定查询的记录，支持排序和分页。v2 的 columns 可为输出字段设置 label 表头及 ${tableColumnFormats.join("、")} 格式。布局字段 width(64–800)、pin(left/right/none)、hidden、order(0–99)、wrap、align(left/center/right)、group、hint。保留至少一列原始字段可见。computed 支持基于已输出字段的算术、比例、日期差、剩余天数、拼接和状态显示，不支持用计算列查询。单独编辑列展示用 table.columns，调整排序或每页条数用 replace。`,
    detail: "默认展示绑定查询的首条记录。第二版可通过行绑定打开所选记录。",
    metric: "展示查询首行的字段值，包括汇总值。",
    chart: "折线图或柱状图。使用横轴字段 xField 和数值字段 yField，按查询顺序展示。",
    count: {
        description: "统计全部匹配记录。卡片 filters 仅限定自身统计范围；filtersFrom 可复用同一查询的表格筛选控件，两者同时生效。",
        displays: countDisplayDefinitions.map(({ type, description }) => ({ type, description })),
    },
    placeholder: "说明未支持的能力，无数据绑定。",
} satisfies Record<BlockType, string | CountCapability>
