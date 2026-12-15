import { createContext, useContext, useSyncExternalStore } from "react"
import type useEmblaCarousel from "embla-carousel-react"
import type { UseEmblaCarouselType } from "embla-carousel-react"

export type CarouselApi = UseEmblaCarouselType[1]
type UseCarouselParameters = Parameters<typeof useEmblaCarousel>
type CarouselOptions = UseCarouselParameters[0]
type CarouselPlugin = UseCarouselParameters[1]

export type CarouselProps = {
    opts?: CarouselOptions
    plugins?: CarouselPlugin
    orientation?: "horizontal" | "vertical"
    setApi?: (api: CarouselApi) => void
}

type CarouselContextProps = {
    carouselRef: ReturnType<typeof useEmblaCarousel>[0]
    api: ReturnType<typeof useEmblaCarousel>[1]
    scrollPrev: () => void
    scrollNext: () => void
    canScrollPrev: boolean
    canScrollNext: boolean
} & CarouselProps

export const CarouselContext = createContext<CarouselContextProps | null>(null)

export function useCarousel() {
    const context = useContext(CarouselContext)

    if (!context) {
        throw new Error("useCarousel must be used within a <Carousel />")
    }

    return context
}

export function useCarouselControls(api: CarouselApi) {
    function subscribe(notify: () => void) {
        api?.on("reInit", notify)
        api?.on("select", notify)
        return () => {
            api?.off("reInit", notify)
            api?.off("select", notify)
        }
    }

    const canScrollPrev = useSyncExternalStore(subscribe, () => api?.canScrollPrev() ?? false, () => false)
    const canScrollNext = useSyncExternalStore(subscribe, () => api?.canScrollNext() ?? false, () => false)
    return { canScrollPrev, canScrollNext }
}
