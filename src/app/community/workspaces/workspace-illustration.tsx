import { BrandGlyph } from "@/components/layout/brand-glyph"

// Decorative overview of the blocks in a workspace. No records or live metrics are displayed.
export function WorkspaceIllustration() {
    return (
        <svg aria-hidden="true" viewBox="0 0 480 340" fill="none"
            className="pointer-events-none order-first mx-auto w-full max-w-56 text-primary @min-[512px]:max-w-72 @min-[740px]:order-last @min-[740px]:max-w-md">
            <circle cx="240" cy="170" r="159" fill="var(--info)" opacity=".09" />
            <g stroke="currentColor" strokeWidth="1.5" strokeDasharray="3 6" opacity=".42">
                <path d="M117 86H44a14 14 0 0 0-14 14v116a14 14 0 0 0 14 14h57M351 94h87a14 14 0 0 1 14 14v122a14 14 0 0 1-14 14h-40" />
            </g>
            <g stroke="var(--chart-3)" strokeWidth="3" strokeLinecap="round">
                <path d="M53 51h14m-7-7v14m300 246h10m-5-5v10" />
            </g>
            <g fill="var(--chart-2)"><circle cx="422" cy="55" r="5" /><circle cx="129" cy="302" r="4" /></g>
            <rect x="72" y="58" width="330" height="220" rx="13" fill="var(--card)" stroke="currentColor" strokeWidth="2.5" />
            <path d="M73 89V71q0-12 12-12h304q12 0 12 12v18Z" fill="currentColor" />
            <svg x="84" y="65" width="18" height="18" className="text-primary-foreground"><BrandGlyph /></svg>
            <path d="M111 74h46" stroke="var(--primary-foreground)" strokeWidth="5" strokeLinecap="round" opacity=".9" />
            <circle cx="380" cy="74" r="7" fill="var(--primary-foreground)" opacity=".8" />
            <g stroke="currentColor" strokeWidth="1.25" opacity=".14">
                <path d="M94 133h183M94 159h183M94 185h183M96 220h240M96 243h240M291 106v86" />
            </g>
            <path d="M95 112h58m156 0h39" stroke="currentColor" strokeLinecap="round" strokeWidth="6" opacity=".6" />
            <path d="M95 178l34-23 32 9 42-28 30 13 39-26v62H95Z" fill="var(--chart-3)" opacity=".13" />
            <g stroke="var(--chart-3)" strokeWidth="3.5" strokeLinejoin="round" strokeLinecap="round">
                <path d="M95 178l34-23 32 9 42-28 30 13 39-26" />
                <circle cx="203" cy="136" r="4.5" fill="var(--card)" />
                <circle cx="272" cy="123" r="4.5" fill="var(--card)" />
            </g>
            <g fill="currentColor">
                <rect x="307" y="155" width="12" height="30" rx="2" opacity=".45" />
                <rect x="327" y="142" width="12" height="43" rx="2" opacity=".7" />
                <rect x="347" y="149" width="12" height="36" rx="2" opacity=".45" />
                <rect x="367" y="127" width="12" height="58" rx="2" />
            </g>
            <g stroke="currentColor" strokeWidth="6" strokeLinecap="round">
                <path d="M98 207h41m43 0h28m48 0h25" opacity=".36" />
                <path d="M98 231h52m32 0h41m35 0h24m-184 24h32m52 0h36m40 0h44" opacity=".15" />
            </g>
            <circle cx="386" cy="243" r="51" fill="var(--card)" stroke="currentColor" strokeWidth="2.5" />
            <g transform="translate(386 243) rotate(-90)" strokeWidth="16">
                <circle r="32" stroke="var(--chart-3)" strokeDasharray="93 202" />
                <circle r="32" stroke="currentColor" strokeDasharray="61 202" strokeDashoffset="-98" />
                <circle r="32" stroke="var(--chart-2)" strokeDasharray="32 202" strokeDashoffset="-164" />
            </g>
        </svg>
    )
}
