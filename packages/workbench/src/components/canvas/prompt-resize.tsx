import { useLayoutEffect, useRef, useState } from "react";
import { MoveDiagonal2 } from "lucide-react";

type Size = { width: number; height: number };
let preferred: Size | undefined;
export function usePromptResize(reveal: () => void) {
    const revealCurrent = useRef(reveal);
    useLayoutEffect(() => {
        revealCurrent.current = reveal;
    });
    const fitAfterResize = useRef(() => {});
    const panel = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        const el = panel.current;
        const stage = el?.closest<HTMLElement>("[data-canvas-stage]");
        if (!stage || !el) return;
        const parent = el.closest<HTMLElement>("[data-node-panel]") || el;
        let frame = 0;
        let settle = 0;
        // Keep browser focus scrolling out of the transformed scene. Only reframe an
        // obscured panel on mount or resize; never follow the user's normal panning.
        const check = () => {
            cancelAnimationFrame(frame);
            window.clearTimeout(settle);
            if (drag.current || !el.isConnected) return;
            const initial = el.getBoundingClientRect();
            // The Agent drawer animates the viewport size. Wait for the existing
            // pan and drawer animation to finish instead of restarting it on every frame.
            settle = window.setTimeout(() => {
                frame = requestAnimationFrame(() => {
                    if (drag.current || !el.isConnected) return;
                    const box = el.getBoundingClientRect();
                    if (Math.abs(initial.left - box.left) > 0.5 || Math.abs(initial.top - box.top) > 0.5) {
                        check();
                        return;
                    }
                    const bounds = stage.getBoundingClientRect();
                    const dock = stage.parentElement?.querySelector("[data-canvas-bottom-toolbar]")?.getBoundingClientRect();
                    const bottom = Math.min(bounds.bottom, dock?.top || bounds.bottom);
                    if (
                        box.bottom > bottom - 6 ||
                        box.left < bounds.left + 6 ||
                        box.right > bounds.right - 6 ||
                        box.top < bounds.top
                    )
                        revealCurrent.current();
                });
            }, 120);
        };
        fitAfterResize.current = check;
        const fit = () => {
            const limit = stage.clientWidth - 24;
            parent.style.setProperty("--canvas-inner-width", stage.clientWidth + "px");
            const width = Math.min(limit, el.style.width ? parseFloat(el.style.width) : Infinity);
            el.toggleAttribute("data-compact", width < 480);
            el.toggleAttribute("data-small", width < 345);
            check();
        };
        const observer = new ResizeObserver(fit);
        observer.observe(stage);
        observer.observe(el);
        fit();
        return () => {
            observer.disconnect();
            window.clearTimeout(settle);
            cancelAnimationFrame(frame);
        };
    }, []);
    const [size, set] = useState<Size | undefined>(preferred);
    const drag = useRef<(Size & { x: number; y: number; id: number }) | null>(null);
    const change = (next?: Size) => {
        preferred = next
            ? {
                  width: Math.min(Math.max(440, next.width), Math.max(0, window.innerWidth - 24)),
                  height: Math.min(Math.max(64, next.height), Math.max(160, window.innerHeight - 180)),
              }
            : undefined;
        set(preferred);
    };
    const handle = (
        <button
            type="button"
            aria-label="调整提示词框大小"
            title="拖动调整宽高，双击还原，也可用方向键调整"
            className="absolute -bottom-1 right-1 flex size-6 touch-none cursor-nwse-resize items-center justify-center rounded-md opacity-60 hover:bg-muted hover:opacity-100"
            onPointerDown={(e) => {
                if (e.button !== 0) return;
                e.preventDefault();
                const editor = e.currentTarget.parentElement!;
                drag.current = {
                    x: e.clientX,
                    y: e.clientY,
                    width: editor.parentElement!.offsetWidth,
                    height: editor.offsetHeight,
                    id: e.pointerId,
                };
                e.currentTarget.setPointerCapture(e.pointerId);
            }}
            onPointerMove={(e) => {
                const d = drag.current;
                if (!d || d.id !== e.pointerId) return;
                change({ width: d.width + 2 * (e.clientX - d.x), height: d.height + e.clientY - d.y });
            }}
            onLostPointerCapture={() => {
                drag.current = null;
                fitAfterResize.current();
            }}
            onDoubleClick={() => change()}
            onClick={(e) => {
                if (e.detail === 0) change();
            }}
            onKeyDown={(e) => {
                if (!e.key.startsWith("Arrow")) return;
                e.preventDefault();
                e.stopPropagation();
                const el = e.currentTarget.parentElement!;
                change({
                    width: el.parentElement!.offsetWidth + (e.key === "ArrowRight" ? 32 : e.key === "ArrowLeft" ? -32 : 0),
                    height: el.offsetHeight + (e.key === "ArrowDown" ? 20 : e.key === "ArrowUp" ? -20 : 0),
                });
            }}
        >
            <MoveDiagonal2 className="size-4" />
        </button>
    );
    return { handle, size, panel };
}
