import { finishTurnSchema } from "../schemas/model-output.js"

export const finishTurn = {
    description: "结束本轮，只引用本轮结果的 ref。text 的 refs 引用事实，evidence 展示已核实的结构，draft 交付已通过校验的候选。需要用户决定时只用一个 question，简述已核实的依据，用业务语言问一件事，尽量提供可选项。不要列问题清单或在 text 里追问。选项仅在指向可选对象时填写 ref，可用结果引用加冒号和从零开始的行号定位对象。问题和候选互斥。",
    inputSchema: finishTurnSchema,
}
