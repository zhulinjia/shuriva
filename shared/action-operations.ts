// Public protocol metadata only. The server decides which operations and fields
// are available for each source and checks the grant again at execution time.
export const noteOperation = {
    id: "support.note.update", version: 1, event: "rowSubmit", resultKind: "confirmation",
    label: "修改客服备注", supportsPeriod: false,
} as const
export const exportOperation = {
    id: "file.export", version: 1, event: "pageSubmit", resultKind: "download",
    label: "导出当前页", supportsPeriod: true,
} as const
export const refundOperation = {
    id: "refund.request", version: 1, event: "rowSubmit", resultKind: "confirmation",
    label: "申请退款", supportsPeriod: true,
} as const
export const refundConfirmationLabel = `${refundOperation.label}（沙箱）` as const

export const actionOperations = {
    [noteOperation.id]: noteOperation,
    [exportOperation.id]: exportOperation,
    [refundOperation.id]: refundOperation,
} as const
