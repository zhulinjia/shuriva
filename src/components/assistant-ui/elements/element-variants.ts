import { cva } from "class-variance-authority"

export const fileVariants = cva(
    "aui-file-root inline-flex items-center gap-3 rounded-lg transition-colors",
    {
        variants: {
            variant: {
                outline: "border-border hover:bg-muted/50 border",
                ghost: "hover:bg-muted/50",
                muted: "bg-muted/50 hover:bg-muted/70",
            },
            size: {
                sm: "px-2.5 py-1.5 text-xs",
                default: "px-3 py-2 text-sm",
                lg: "px-4 py-3 text-base",
            },
        },
        defaultVariants: {
            variant: "outline",
            size: "default",
        },
    },
)

export const imageVariants = cva(
    "aui-image-root relative overflow-hidden rounded-lg",
    {
        variants: {
            variant: {
                outline: "border-border border",
                ghost: "",
                muted: "bg-muted/50",
            },
            size: {
                sm: "max-w-64",
                default: "max-w-96",
                lg: "max-w-[512px]",
                full: "w-full",
            },
        },
        defaultVariants: {
            variant: "outline",
            size: "default",
        },
    },
)

export const reasoningVariants = cva("aui-reasoning-root mb-4 w-full", {
    variants: {
        variant: {
            outline: "rounded-lg border px-3 py-2",
            ghost: "",
            muted: "bg-muted/50 rounded-lg px-3 py-2",
        },
    },
    defaultVariants: {
        variant: "outline",
    },
})

export const toolGroupVariants = cva("aui-tool-group-root group/tool-group w-full", {
    variants: {
        variant: {
            outline: "rounded-lg border py-3",
            ghost: "",
            muted: "border-muted-foreground/30 bg-muted/30 rounded-lg border py-3",
        },
    },
    defaultVariants: { variant: "outline" },
})
