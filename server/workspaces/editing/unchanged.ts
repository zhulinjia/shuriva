// Equality is evidence about the proposed settings only. Let the turn decide
// whether the proposal needs another attempt before returning a receipt.
export function unchanged(subviewOwnerId?: string, ownerTitle?: string) {
    return { kind: "unchanged" as const, subviewOwnerId, ownerTitle }
}
export type Unchanged = ReturnType<typeof unchanged>
