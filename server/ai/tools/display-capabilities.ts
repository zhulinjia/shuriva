import { chartAnalysisSchema } from "../../../shared/schemas/workspace-blocks/chart.js"

// No component-specific formats or synthetic examples that imply a default rendering.
export function displayCapabilities() {
    return {
        source: "默认展示授权原值。需要转换时，查看当前 transformTargets，用 plan_transform 自主设计脚本。",
        inspection: "按需用 inspect_field 核对授权字段。mapped=true 的同一目标可在脚本中使用 lookup，不自动映射。",
        chart: {
            warningOperator: chartAnalysisSchema.shape.warningOperator.description,
            anomalyMultiplier: chartAnalysisSchema.shape.anomalyMultiplier.description,
        },
    }
}
