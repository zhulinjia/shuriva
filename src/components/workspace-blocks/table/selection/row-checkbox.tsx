import { memo, type ComponentProps } from "react"
import { CheckIcon } from "lucide-react"
import { Checkbox, SelectionCheckboxButton } from "@/components/ui/checkbox"

// Inserting either the check or the mixed-state dash forces layout of the entire
// native table. Keep both in fixed positions and only change their visibility.
export function SelectionCheckbox({ checked, indeterminate, ...props }: Pick<ComponentProps<typeof Checkbox>,
    "aria-label" | "disabled" | "onCheckedChange" | "indeterminate"> & { checked: boolean }) {
    return (
        <Checkbox {...props} checked={checked} indeterminate={indeterminate}
            className="mx-auto select-none transition-none [contain:layout_size]">
            <CheckIcon aria-hidden className={`absolute size-3.5 ${checked && !indeterminate ? "" : "invisible"}`} />
            {indeterminate !== undefined && <span aria-hidden
                className={`absolute h-0.5 w-2 bg-current ${indeterminate ? "" : "invisible"}`} />}
        </Checkbox>
    )
}

export const RowCheckbox = memo(function RowCheckbox({ index, checked, disabled, toggle }: {
    index: number
    checked: boolean
    disabled: boolean
    toggle: (index: number, shift: boolean) => void
}) {
    return <SelectionCheckboxButton className="mx-auto [contain:layout_size]" aria-label={`选择第 ${index + 1} 行`} disabled={disabled}
        checked={checked} onClick={event => toggle(index, event.shiftKey)} />
})
