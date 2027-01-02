import { failureExplanationSchema, finishTurnSchema, replySchema } from "../schemas/model-output.js"

const common = "只引用本轮结果的 ref。text 的 refs 引用事实，evidence 展示已核实的结构。需要用户决定时至多附一个 question，简述依据，用业务语言问一件事，尽量提供可选项。选项仅在指向可选对象时填写 ref，可用结果引用加冒号和从零开始的行号定位对象。"

export const finishTurn = {
    description: "结束本轮。答疑、需求分析或设计讨论用 text 给出建议和理由，可附 question。操作受阻时用一个 explanation 写明事实、原因、未生效部分及可行建议。预检、计划和失败提案都不是成功回执。" + common,
    inputSchema: replySchema,
}
export const summarizeTurn = {
    description: "用 draft 引用一次已通过校验的候选。可用 text 解释设计、布局和使用方式，区分草稿内容与后续建议。可附未完成项的 explanation 和问题。" + common,
    inputSchema: finishTurnSchema,
}

export const explainFailure = {
    description: "仅返回一个 explanation，说明未完成的原因和下一步。不要附带引用、操作、选项或进度。",
    inputSchema: failureExplanationSchema,
}
