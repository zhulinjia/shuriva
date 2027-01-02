import { transformExampleSchema } from "../../../shared/schemas/transform-preview.js"
import { z } from "zod"
import { MAX_TASK_ITEMS } from "../../../shared/schemas/task-progress.js"
import { transformSourceSchema, transformSpecSchema } from "../../../shared/schemas/browser-transform.js"
import { taskRequirementSchema } from "../../workspaces/editing/schemas/edit-commands.js"

const reference = z.string().regex(/^[A-Za-z0-9_-]{8}$/)
const target = z.strictObject({
    targetRef: reference.describe("transformTargets 内要修改显示效果的字段 ref。"),
    scope: transformSpecSchema.shape.scope,
    fields: transformSpecSchema.shape.fields.describe("按名称声明实际输入，目标名排第一。value 仅一项，row/page 只选当前组件所需的可读字段。"),
    output: transformSpecSchema.shape.output,
    requirement: taskRequirementSchema,
    lookup: z.boolean().optional().describe("使用 inspect_field 核对后 mapped=true 的同一目标字段字典时设 true。仅提供 lookup(raw) 查询函数，不会自动改变显示。"),
    existingIntent: z.enum(["full_replacement", "preserve_unknown"]).optional()
        .describe("已有脚本时可说明完整替换或保留原意。结合可核实要求自行判断，不需要用户重述已有要求。"),
})
export type TransformTargetPlan = z.infer<typeof target>
export const planTransformSchema = target.extend({
    additional: z.array(target).min(1).optional().describe("本次一并生成的其他目标，每项独立声明同一组处理参数。"),
    nextTargetRefs: z.array(reference).min(1).max(MAX_TASK_ITEMS - 1).optional()
        .describe("仅用于提示后续待处理目标，不含本次提案目标。"),
})

export const repairTransformSchema = z.strictObject({
    example: transformExampleSchema.optional().describe("可附独立构造的合成输入和预期标量，仅在浏览器用虚构数据验证。"),
    source: transformSourceSchema.describe("完整同步函数源码，只使用规定的参数和返回约定。"),
})

export const transformBlockSchema = z.enum(["missing_mapping", "missing_input", "missing_rule", "unsupported"])
export type TransformBlock = z.infer<typeof transformBlockSchema>

export const scriptReasons = {
    missing_mapping: "当前脚本缺少必要的取值映射。",
    missing_input: "当前脚本的授权输入缺少必要字段。",
    missing_rule: "当前脚本缺少必要的处理规则。",
    unsupported: "当前脚本的处理范围或能力无法实现要求。",
} satisfies Record<TransformBlock, string>

// These are the only validation messages a failure explanation may receive.
// A rejected argument, field reference or provider message is never replayed.
export const transformValidation = {
    targetRef: "使用当前 transformTargets 中可修改的目标 ref，不能选择 inputOnly。",
    output: "返回类型必须与目标字段声明的 output 一致。",
    fields: "只声明当前组件可读的输入名，首项为目标字段，不能重复。单值处理只读目标本身。",
    scope: "处理范围与当前已授权的输入或目标不匹配。",
    requirement: "仅整理当前显示算法所需的要求，省略私有值。",
    additional: "同一展示目标不能在同一提案中重复提交。",
    nextTargetRefs: "后续目标须使用当前可修改的不同字段 ref，不能包含本次提案目标。",
    lookup: "此目标尚无有效字典。核对同一组件同一输出的 inspect_field 映射，或省略 lookup 自主生成算法。",
}

export function transformFailure(path: (string | number)[]) {
    const property = path.at(-1)
    if (typeof property === "string" && Object.hasOwn(transformValidation, property))
        return transformValidation[property as keyof typeof transformValidation]
}

export const writeTransformSchema = repairTransformSchema.partial().extend({
    blocked: transformBlockSchema.optional().describe("无法生成时只提交受阻原因，交回主助手判断。"),
}).refine(({ blocked, example }) => !blocked || !example, { path: ["example"],
    params: { publicReason: "没有源码时不填写 example。" } }).refine(({ source, blocked }) => Boolean(source) !== Boolean(blocked),
    { params: { publicReason: "source 与 blocked 必须且只能提供一项。" } })
