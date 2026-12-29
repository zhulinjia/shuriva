// API discovery grants declared structure only. Neither an operation's AI flag
// nor a successful browser read authorizes sharing response data with a model.
export const apiInspection = {
    mode: "schema", valuesReturned: false,
    blockedReason: "接口仅授权结构发现。可用 describe_dataset 核对字段类型和可空性，不能读取响应值或推断实际取值。",
} as const
