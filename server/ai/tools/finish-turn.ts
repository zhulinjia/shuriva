import { finishTurnSchema } from "../schemas/model-output.js"

export const finishTurn = {
    description: "结束本轮。text 的 refs 引用事实，evidence 展示已核实的结构，draft 必须引用已通过校验的候选。只使用本轮结果的 ref。需要补充或选择时用一个 question，不把追问写在 text。先说明核实了什么、哪里仍有歧义，再用业务语言询问并尽可能提供具体可选项，避免要求用户提供技术字段名。选项仅在指向可选对象时填写 ref，可用结果引用加冒号和从零开始的行号定位对象。问题和候选互斥。",
    inputSchema: finishTurnSchema,
}
