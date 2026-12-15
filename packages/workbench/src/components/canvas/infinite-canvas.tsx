import React, { useCallback, useEffect, useRef, useState } from "react";

import { sanitizeViewport } from "@workbench/lib/canvas/canvas-session";
import { canvasThemes, type CanvasBackgroundMode } from "@workbench/lib/canvas-theme";
import { isEditableEventTarget, isImeComposing } from "@workbench/lib/keyboard-event";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import type { ViewportTransform } from "@workbench/types/canvas";

type InfiniteCanvasProps = {
    containerRef: React.RefObject<HTMLDivElement | null>;
    viewport: ViewportTransform;
    tool: "select" | "pan";
    backgroundMode?: CanvasBackgroundMode;
    onViewportChange: (viewport: ViewportTransform) => void;
    onCanvasMouseDown?: (event: React.PointerEvent<HTMLDivElement>) => void;
    onCanvasDeselect?: () => void;
    onCanvasDoubleClick?: (event: React.MouseEvent<HTMLDivElement>) => void;
    onContextMenu?: (event: React.MouseEvent) => void;
    onDrop?: (event: React.DragEvent<HTMLDivElement>) => void;
    children: React.ReactNode;
};

const navigationBoundary = "[data-canvas-no-zoom],[role='dialog'],[role='alertdialog'],[role='menu'],[role='listbox']";
const MIN_SCALE = 0.05;
const MAX_SCALE = 5;
const MAX_TRANSLATE = 1e7;

function clampViewport(candidate: ViewportTransform, fallback: ViewportTransform): ViewportTransform {
    const safe = sanitizeViewport(candidate, fallback);
    return {
        x: Math.min(Math.max(safe.x, -MAX_TRANSLATE), MAX_TRANSLATE),
        y: Math.min(Math.max(safe.y, -MAX_TRANSLATE), MAX_TRANSLATE),
        k: Math.min(Math.max(safe.k, MIN_SCALE), MAX_SCALE),
    };
}

export function normalizeWheelDelta(event: { deltaX: number; deltaY: number; deltaMode: number }) {
    const multiplier = event.deltaMode === 1 ? 32 : event.deltaMode === 2 ? 320 : 1;
    const dx = Number.isFinite(event.deltaX) ? event.deltaX * multiplier : 0;
    const dy = Number.isFinite(event.deltaY) ? event.deltaY * multiplier : 0;
    return { dx, dy };
}

/**
 * 区分触控板高频双指捏合（ctrlKey + deltaMode === 0 + 小步长像素增量）与
 * Windows 普通物理刻度滚轮（含 deltaMode === 1 行模式、deltaMode === 2 页模式，以及按住 Ctrl + 物理滚轮 ±100/±120），
 * 确保 Windows 鼠标滚轮每格稳定缩放约 12%~15%，绝不因 Ctrl + 物理滚轮触发 200% 跳变。
 */
export function computeWheelZoomFactor(event: {
    deltaX: number;
    deltaY: number;
    deltaMode: number;
    ctrlKey?: boolean;
    metaKey?: boolean;
}): number {
    const { dy } = normalizeWheelDelta(event);
    if (dy === 0) return 1;
    const hasZoomModifier = Boolean(event.ctrlKey || event.metaKey);
    const isFineTrackpadPinch = hasZoomModifier && event.deltaMode === 0 && Math.abs(dy) < 50;
    const clampedDelta = isFineTrackpadPinch
        ? Math.max(-80, Math.min(80, -dy))
        : Math.max(-180, Math.min(180, -dy));
    const sensitivity = isFineTrackpadPinch ? 0.0085 : 0.00125;
    return Math.exp(clampedDelta * sensitivity);
}

export function shouldSuppressMiddleClickAutoscroll(event: {
    button: number;
    target?: EventTarget | null;
    currentTarget?: EventTarget | null;
}): boolean {
    if (event.button !== 1) return false;
    const target = event.target && typeof (event.target as Element).closest === "function" ? (event.target as Element) : null;
    if (target?.closest(navigationBoundary)) return false;
    if (
        event.currentTarget &&
        typeof (event.currentTarget as Element).contains === "function" &&
        target &&
        typeof Node !== "undefined" &&
        target instanceof Node &&
        !(event.currentTarget as Element).contains(target)
    ) {
        return false;
    }
    return true;
}

export function InfiniteCanvas({
    containerRef,
    viewport: rawViewport,
    tool,
    backgroundMode = "lines",
    onViewportChange,
    onCanvasMouseDown,
    onCanvasDeselect,
    onCanvasDoubleClick,
    onContextMenu,
    onDrop,
    children,
}: InfiniteCanvasProps) {
    const viewport = sanitizeViewport(rawViewport);
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const panState = useRef({
        isPanning: false,
        startX: 0,
        startY: 0,
        initialX: 0,
        initialY: 0,
        hasMoved: false,
        startedOnBackground: false,
    });
    const latestViewportRef = useRef<ViewportTransform>(viewport);
    const frameRef = useRef<number | null>(null);
    const nextViewportRef = useRef<ViewportTransform | null>(null);
    const wheelPanLockUntilRef = useRef(0);
    const [isSpacePressed, setIsSpacePressed] = useState(false);
    const [isControlPressed, setIsControlPressed] = useState(false);
    const [isPanning, setIsPanning] = useState(false);

    useEffect(() => {
        latestViewportRef.current = viewport;
    }, [viewport.x, viewport.y, viewport.k]);

    const scheduleViewportCommit = useCallback(
        (candidate: ViewportTransform) => {
            const clamped = clampViewport(candidate, latestViewportRef.current);
            latestViewportRef.current = clamped;
            nextViewportRef.current = clamped;
            if (frameRef.current !== null) return;
            frameRef.current = requestAnimationFrame(() => {
                frameRef.current = null;
                const pending = nextViewportRef.current;
                if (pending) {
                    nextViewportRef.current = null;
                    onViewportChange(pending);
                }
            });
        },
        [onViewportChange],
    );

    useEffect(
        () => () => {
            if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
            frameRef.current = null;
            document.body.style.cursor = "";
        },
        [],
    );

    useEffect(() => {
        let canvasSpaceHeld = false;
        const handleKeyDown = (event: KeyboardEvent) => {
            if (isImeComposing(event)) return;
            if (event.key === "Control") setIsControlPressed(true);
            if (event.code !== "Space") return;
            if (!canvasSpaceHeld) {
                if (
                    event.repeat ||
                    isEditableEventTarget(event, {
                        includeButtons: true,
                        includeCanvasIgnore: true,
                        includeDialogs: true,
                    })
                ) {
                    return;
                }
                canvasSpaceHeld = true;
                setIsSpacePressed(true);
            }
            if (canvasSpaceHeld) event.preventDefault();
        };

        const handleKeyUp = (event: KeyboardEvent) => {
            if (event.code === "Space" && canvasSpaceHeld) {
                event.preventDefault();
                canvasSpaceHeld = false;
                setIsSpacePressed(false);
            }
            if (event.key === "Control") setIsControlPressed(false);
        };

        const handleBlur = () => {
            canvasSpaceHeld = false;
            setIsSpacePressed(false);
            setIsControlPressed(false);
            panState.current.isPanning = false;
            setIsPanning(false);
            document.body.style.cursor = "";
        };

        window.addEventListener("keydown", handleKeyDown);
        window.addEventListener("keyup", handleKeyUp);
        window.addEventListener("blur", handleBlur);
        return () => {
            window.removeEventListener("keydown", handleKeyDown);
            window.removeEventListener("keyup", handleKeyUp);
            window.removeEventListener("blur", handleBlur);
            if (canvasSpaceHeld || panState.current.isPanning) {
                document.body.style.cursor = "";
            }
        };
    }, []);

    const handleWheel = (event: React.WheelEvent<HTMLDivElement>) => {
        const target = event.target instanceof Element ? event.target : null;
        // Portal 的 React 事件会沿组件树回到画布；只有画布 DOM 内的事件才调整视口。
        if (!target || !event.currentTarget.contains(target) || target.closest(navigationBoundary)) return;
        const rect = containerRef.current?.getBoundingClientRect();
        if (!rect || rect.width <= 0 || rect.height <= 0) return;

        const current = latestViewportRef.current;
        const { dx, dy } = normalizeWheelDelta(event);
        if (dx === 0 && dy === 0) return;

        const isPinch = event.ctrlKey || event.metaKey;
        const now = typeof performance !== "undefined" ? performance.now() : Date.now();
        const isTrackpadHorizontalSwipe = !isPinch && event.deltaMode === 0 && Math.abs(dx) > 0 && (Math.abs(dx) >= Math.abs(dy) * 0.6 || now < wheelPanLockUntilRef.current);

        if (event.shiftKey && !isPinch) {
            scheduleViewportCommit({
                x: current.x - (dx !== 0 ? dx : dy),
                y: current.y - (dx !== 0 ? dy : 0),
                k: current.k,
            });
            return;
        }

        if (isTrackpadHorizontalSwipe) {
            wheelPanLockUntilRef.current = now + 180;
            scheduleViewportCommit({
                x: current.x - dx,
                y: current.y - dy,
                k: current.k,
            });
            return;
        }

        const factor = computeWheelZoomFactor(event);
        const newScale = Math.min(Math.max(current.k * factor, MIN_SCALE), MAX_SCALE);

        const mouseX = event.clientX - rect.left;
        const mouseY = event.clientY - rect.top;
        const worldX = (mouseX - current.x) / current.k;
        const worldY = (mouseY - current.y) / current.k;

        scheduleViewportCommit({
            x: mouseX - worldX * newScale,
            y: mouseY - worldY * newScale,
            k: newScale,
        });
    };

    const beginPanSession = (event: React.PointerEvent<HTMLDivElement>, isBackgroundClick: boolean) => {
        event.preventDefault();
        try {
            event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
            /* synthetic or detached pointer */
        }
        const current = latestViewportRef.current;
        panState.current = {
            isPanning: true,
            startX: event.clientX,
            startY: event.clientY,
            initialX: current.x,
            initialY: current.y,
            hasMoved: false,
            startedOnBackground: isBackgroundClick,
        };
        setIsPanning(true);
        document.body.style.cursor = "grabbing";
    };

    const handlePointerDownCapture = (event: React.PointerEvent<HTMLDivElement>) => {
        if (event.button !== 1) return;
        const target = event.target instanceof Element ? event.target : null;
        if (!target || !event.currentTarget.contains(target) || target.closest(navigationBoundary)) return;
        if (target.closest("[data-connection-create-menu]")) return;
        // Windows 鼠标中键在画布任意位置（含节点卡片上方）均可按住平滑拖拽平移，且不被子节点的 stopPropagation 拦截
        event.stopPropagation();
        const isBackgroundClick = !target.closest("[data-node-id],[data-connection-id]");
        beginPanSession(event, isBackgroundClick);
    };

    const handleMiddleMouseNativeSuppress = (event: React.MouseEvent<HTMLDivElement>) => {
        // 阻止 Windows Chrome / Edge / Electron 点击鼠标中键时弹出原生双向自动滚屏圆标（MiddleClickAutoscroll）
        if (shouldSuppressMiddleClickAutoscroll(event)) {
            event.preventDefault();
        }
    };

    const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
        const target = event.target instanceof Element ? event.target : null;
        if (!target || !event.currentTarget.contains(target) || target.closest(navigationBoundary)) return;
        if (target?.closest("[data-connection-create-menu]")) return;
        const isBackgroundClick = !target?.closest("[data-node-id],[data-connection-id]");
        const temporaryTool = event.ctrlKey || isSpacePressed;
        const activeTool = temporaryTool ? (tool === "select" ? "pan" : "select") : tool;
        const shouldPan = event.button === 1 || (event.button === 0 && activeTool === "pan" && isBackgroundClick);

        if (shouldPan) {
            beginPanSession(event, isBackgroundClick);
            return;
        }

        if (event.button === 0 && isBackgroundClick) {
            event.preventDefault();
            try {
                event.currentTarget.setPointerCapture(event.pointerId);
            } catch {
                /* synthetic or detached pointer */
            }
            onCanvasMouseDown?.(event);
        }
    };

    const handleDoubleClick = (event: React.MouseEvent<HTMLDivElement>) => {
        const target = event.target instanceof Element ? event.target : null;
        if (!target || !event.currentTarget.contains(target) || target.closest(navigationBoundary) || target.closest("[data-node-id],[data-connection-id]")) return;
        onCanvasDoubleClick?.(event);
    };

    useEffect(() => {
        const handlePointerMove = (event: PointerEvent) => {
            if (!panState.current.isPanning) return;

            const dx = event.clientX - panState.current.startX;
            const dy = event.clientY - panState.current.startY;
            if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
                panState.current.hasMoved = true;
            }

            scheduleViewportCommit({
                x: panState.current.initialX + dx,
                y: panState.current.initialY + dy,
                k: latestViewportRef.current.k,
            });
        };

        const handlePointerUp = () => {
            if (!panState.current.isPanning) return;

            if (!panState.current.hasMoved && panState.current.startedOnBackground) {
                onCanvasDeselect?.();
            }
            panState.current.isPanning = false;
            setIsPanning(false);
            document.body.style.cursor = "";
        };

        window.addEventListener("pointermove", handlePointerMove);
        window.addEventListener("pointerup", handlePointerUp);
        window.addEventListener("pointercancel", handlePointerUp);
        return () => {
            window.removeEventListener("pointermove", handlePointerMove);
            window.removeEventListener("pointerup", handlePointerUp);
            window.removeEventListener("pointercancel", handlePointerUp);
            document.body.style.cursor = "";
        };
    }, [onCanvasDeselect, scheduleViewportCommit]);

    useEffect(() => {
        const container = containerRef.current;
        if (!container) return;

        // Prevent canvas scrolling from moving the page while preserving native scrolling inside overlays and dialogs.
        const preventWheelScroll = (event: WheelEvent) => {
            const target = event.target instanceof Element ? event.target : null;
            if (target?.closest(navigationBoundary)) return;
            event.preventDefault();
        };

        // Support native Safari / macOS WKWebView trackpad GestureEvent pinch-to-zoom.
        let gestureBaseScale: number | null = null;
        type WebKitGestureEvent = Event & { scale?: number; clientX?: number; clientY?: number };
        const onGestureStart = (raw: Event) => {
            const event = raw as WebKitGestureEvent;
            const target = event.target instanceof Element ? event.target : null;
            if (target?.closest(navigationBoundary)) return;
            event.preventDefault();
            gestureBaseScale = latestViewportRef.current.k;
        };
        const onGestureChange = (raw: Event) => {
            const event = raw as WebKitGestureEvent;
            if (gestureBaseScale === null || typeof event.scale !== "number" || !Number.isFinite(event.scale) || event.scale <= 0) return;
            const target = event.target instanceof Element ? event.target : null;
            if (target?.closest(navigationBoundary)) return;
            event.preventDefault();
            const rect = container.getBoundingClientRect();
            if (!rect.width || !rect.height) return;
            const current = latestViewportRef.current;
            const newScale = Math.min(Math.max(gestureBaseScale * event.scale, MIN_SCALE), MAX_SCALE);
            const mouseX = (typeof event.clientX === "number" ? event.clientX : rect.left + rect.width / 2) - rect.left;
            const mouseY = (typeof event.clientY === "number" ? event.clientY : rect.top + rect.height / 2) - rect.top;
            const worldX = (mouseX - current.x) / current.k;
            const worldY = (mouseY - current.y) / current.k;
            scheduleViewportCommit({
                x: mouseX - worldX * newScale,
                y: mouseY - worldY * newScale,
                k: newScale,
            });
        };
        const onGestureEnd = () => {
            gestureBaseScale = null;
        };

        container.addEventListener("wheel", preventWheelScroll, { passive: false });
        container.addEventListener("gesturestart", onGestureStart, { passive: false } as AddEventListenerOptions);
        container.addEventListener("gesturechange", onGestureChange, { passive: false } as AddEventListenerOptions);
        container.addEventListener("gestureend", onGestureEnd);
        return () => {
            container.removeEventListener("wheel", preventWheelScroll);
            container.removeEventListener("gesturestart", onGestureStart);
            container.removeEventListener("gesturechange", onGestureChange);
            container.removeEventListener("gestureend", onGestureEnd);
        };
    }, [containerRef, scheduleViewportCommit]);

    const temporaryTool = isControlPressed || isSpacePressed;
    const activeTool = temporaryTool ? (tool === "select" ? "pan" : "select") : tool;
    const cursor = isPanning ? "grabbing" : activeTool === "pan" ? "grab" : undefined;

    return (
        <div
            ref={containerRef}
            data-canvas-stage
            className="relative h-full w-full select-none overflow-clip"
            style={{ background: theme.canvas.background, cursor }}
            onPointerDownCapture={handlePointerDownCapture}
            onPointerDown={handlePointerDown}
            onMouseDownCapture={handleMiddleMouseNativeSuppress}
            onAuxClick={handleMiddleMouseNativeSuppress}
            onDoubleClick={handleDoubleClick}
            onWheel={handleWheel}
            onContextMenu={onContextMenu}
            onDragOver={(event) => event.preventDefault()}
            onDrop={onDrop}
        >
            <CanvasGrid viewport={viewport} mode={backgroundMode} />
            <div
                className="absolute origin-top-left"
                style={{
                    transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.k})`,
                }}
            >
                {children}
            </div>
        </div>
    );
}

function CanvasGrid({ viewport, mode }: { viewport: ViewportTransform; mode: CanvasBackgroundMode }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    if (mode === "blank") return null;

    const safe = sanitizeViewport(viewport);
    // Adaptive step avoids sub-pixel moiré and heavy GPU pattern overdraw when zoomed far out.
    const baseStep = safe.k < 0.14 ? 48 * 8 : safe.k < 0.35 ? 48 * 4 : 48;
    const gridSize = Math.max(8, baseStep * safe.k);
    const x = ((safe.x % gridSize) + gridSize) % gridSize;
    const y = ((safe.y % gridSize) + gridSize) % gridSize;
    const dotSize = safe.k < 0.12 ? 0.9 : 1.15;
    const backgroundImage =
        mode === "dots"
            ? `radial-gradient(circle, ${theme.canvas.dot} ${dotSize}px, transparent ${dotSize + 0.2}px)`
            : `linear-gradient(${theme.canvas.line} 1px, transparent 1px), linear-gradient(90deg, ${theme.canvas.line} 1px, transparent 1px)`;

    return (
        <div
            className="pointer-events-none absolute inset-0 opacity-40"
            style={{
                backgroundImage,
                backgroundSize: `${gridSize}px ${gridSize}px`,
                backgroundPosition: `${x}px ${y}px`,
            }}
        />
    );
}
