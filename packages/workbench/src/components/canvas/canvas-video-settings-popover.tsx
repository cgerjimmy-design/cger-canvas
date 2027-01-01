import { useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Settings2 } from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";

import { VideoSettingsPanel, videoModeLabel, videoResolutionLabel, videoSecondsLabel, videoSizeLabel } from "@workbench/components/video-settings-panel";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { isImeComposing } from "@workbench/lib/keyboard-event";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { findGroupModel, type AiConfig } from "@workbench/stores/use-config-store";

import type { DisplayPrice } from "@workbench/lib/canvas/use-video-price";

type CanvasVideoSettingsPopoverProps = {
    price?: DisplayPrice;
    config: AiConfig;
    onConfigChange: (key: keyof AiConfig, value: string) => void;
    buttonClassName?: string;
    placement?: "topLeft" | "top" | "topRight" | "bottomLeft" | "bottom" | "bottomRight";
};

export function CanvasVideoSettingsPopover({ price, config, onConfigChange, buttonClassName, placement = "topLeft" }: CanvasVideoSettingsPopoverProps) {
    const options = findGroupModel(config, config.model || config.videoModel)?.model?.catalog;
    const referenceOnly = options?.line && !options.line.constraints.frames?.includes("start_image");
    const modeLabel = referenceOnly
        ? (Object.values(options.media ?? {}).some(n => n > 0) ? "普通参考" : "纯文本")
        : videoModeLabel(config.videoMode);
    const selectedQuality = options?.resolutions?.length === 1 ? options.resolutions[0] : /^(2k|4k)$/i.test(config.vquality) ? config.vquality : videoResolutionLabel(config.vquality);
    const selectedSeconds = options?.seconds?.length ? (options.seconds.includes(Number(config.videoSeconds)) ? config.videoSeconds+" 秒" : "选择时长") : videoSecondsLabel(config.videoSeconds);
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const buttonRef = useRef<HTMLSpanElement>(null);
    const panelRef = useRef<HTMLDivElement>(null);
    const [open, setOpen] = useState(false);
    const [buttonRect, setButtonRect] = useState<DOMRect | null>(null);

    useEffect(() => {
        if (!open) return;
        const syncPosition = () => setButtonRect(buttonRef.current?.getBoundingClientRect() || null);
        const closeOnOutsidePointer = (event: PointerEvent) => {
            const target = event.target;
            if (!(target instanceof Node)) return;
            if (buttonRef.current?.contains(target) || panelRef.current?.contains(target)) return;
            setOpen(false);
        };

        const escape = (event: KeyboardEvent) => {
            if (event.key !== "Escape" || isImeComposing(event)) return;
            event.preventDefault();
            event.stopPropagation();
            setOpen(false);
        };
        syncPosition();
        window.addEventListener("keydown", escape, true);
        window.addEventListener("resize", syncPosition);
        window.addEventListener("scroll", syncPosition, true);
        window.addEventListener("pointerdown", closeOnOutsidePointer, true);
        return () => {
            window.removeEventListener("keydown", escape, true);
            window.removeEventListener("resize", syncPosition);
            window.removeEventListener("scroll", syncPosition, true);
            window.removeEventListener("pointerdown", closeOnOutsidePointer, true);
        };
    }, [open]);

    const panel = open && buttonRect ? <VideoSettingsPortal price={price} buttonRect={buttonRect} panelRef={panelRef} placement={placement} theme={theme} config={config} onConfigChange={onConfigChange} /> : null;

    return (
        <>
            <span ref={buttonRef} className="inline-flex min-w-0">
                <Button type="button" size="sm" variant="ghost" aria-expanded={open} className={buttonClassName || "h-8 max-w-[220px] justify-start rounded-full px-2.5"} style={{ background: theme.node.fill, color: theme.node.text }} onClick={() => setOpen((current) => !current)}>
                    <Settings2 className="size-3.5" />
                    <span className="truncate">
                        {selectedQuality} · {videoSizeLabel(config.videoSize)} · {selectedSeconds} · {modeLabel}
                    </span>
                </Button>
            </span>
            {panel}
        </>
    );
}

function VideoSettingsPortal({
    price,
    buttonRect,
    panelRef,
    placement,
    theme,
    config,
    onConfigChange,
}: {
    price?: DisplayPrice;
    buttonRect: DOMRect;
    panelRef: RefObject<HTMLDivElement | null>;
    placement: CanvasVideoSettingsPopoverProps["placement"];
    theme: (typeof canvasThemes)[keyof typeof canvasThemes];
    config: AiConfig;
    onConfigChange: (key: keyof AiConfig, value: string) => void;
}) {
    const width = 356;
    const gap = 8;
    const margin = 12;
    const alignRight = placement?.endsWith("Right");
    const alignCenter = placement === "top" || placement === "bottom";
    const left = alignCenter ? buttonRect.left + buttonRect.width / 2 - width / 2 : alignRight ? buttonRect.right - width : buttonRect.left;
    const topPlacement = placement?.startsWith("top");
    const style = {
        position: "fixed",
        zIndex: 1200,
        width,
        left: Math.max(margin, Math.min(window.innerWidth - width - margin, left)),
        ...(topPlacement ? { bottom: window.innerHeight - buttonRect.top + gap, maxHeight: Math.max(260, buttonRect.top - margin * 2) } : { top: buttonRect.bottom + gap, maxHeight: Math.max(260, window.innerHeight - buttonRect.bottom - margin * 2) }),
        background: theme.toolbar.panel,
        borderRadius: 18,
        boxShadow: "0 18px 54px rgba(28, 25, 23, 0.16)",
        padding: 18,
        overflowY: "auto",
        color: theme.node.text,
    } as const;

    return createPortal(
        <div
            ref={panelRef}
            data-canvas-no-zoom
            data-canvas-shortcuts-ignore
            style={style}
            onPointerDown={(event) => event.stopPropagation()}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
        >
            <VideoSettingsPanel price={price} config={config} onConfigChange={(key, value) => onConfigChange(key, value)} theme={theme} className="space-y-4" />
        </div>,
        document.body,
    );
}
