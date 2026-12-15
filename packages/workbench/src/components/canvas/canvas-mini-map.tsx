import { useCallback, useMemo, useRef, useState } from "react";

import { sanitizeViewport } from "@workbench/lib/canvas/canvas-session";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { getNodeDefinition } from "@workbench/lib/canvas/node-registry";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { type CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import { type ViewportTransform } from "@workbench/types/canvas";

export function Minimap({
    nodes,
    selectedNodeIds,
    viewport: rawViewport,
    viewportSize,
    onViewportChange,
}: {
    nodes: CanvasNodeData[];
    selectedNodeIds?: ReadonlySet<string>;
    viewport: ViewportTransform;
    viewportSize: { width: number; height: number };
    onViewportChange: (viewport: ViewportTransform) => void;
}) {
    const viewport = sanitizeViewport(rawViewport);
    const safeViewW = Number.isFinite(viewportSize.width) && viewportSize.width > 0 ? viewportSize.width : 1200;
    const safeViewH = Number.isFinite(viewportSize.height) && viewportSize.height > 0 ? viewportSize.height : 720;
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const containerRef = useRef<HTMLDivElement>(null);
    const [isDragging, setIsDragging] = useState(false);
    const width = 240;
    const height = 160;

    const { worldBounds, scale, offset } = useMemo(() => {
        const vx = -viewport.x / viewport.k;
        const vy = -viewport.y / viewport.k;
        const vw = safeViewW / viewport.k;
        const vh = safeViewH / viewport.k;

        if (!nodes.length) {
            const minX = Math.min(-500, vx - 120);
            const minY = Math.min(-500, vy - 120);
            const maxX = Math.max(500, vx + vw + 120);
            const maxY = Math.max(500, vy + vh + 120);
            const boundsWidth = Math.max(1, maxX - minX);
            const boundsHeight = Math.max(1, maxY - minY);
            const nextScale = Math.min(width / boundsWidth, height / boundsHeight);
            return {
                worldBounds: { x: minX, y: minY, w: boundsWidth, h: boundsHeight },
                scale: nextScale,
                offset: { x: (width - boundsWidth * nextScale) / 2, y: (height - boundsHeight * nextScale) / 2 },
            };
        }

        let minX = vx;
        let minY = vy;
        let maxX = vx + vw;
        let maxY = vy + vh;

        nodes.forEach((node) => {
            const nx = Number.isFinite(node.position.x) ? node.position.x : 0;
            const ny = Number.isFinite(node.position.y) ? node.position.y : 0;
            const nw = Number.isFinite(node.width) && node.width > 0 ? node.width : 1;
            const nh = Number.isFinite(node.height) && node.height > 0 ? node.height : 1;
            minX = Math.min(minX, nx);
            minY = Math.min(minY, ny);
            maxX = Math.max(maxX, nx + nw);
            maxY = Math.max(maxY, ny + nh);
        });

        minX -= 400;
        minY -= 400;
        maxX += 400;
        maxY += 400;

        const boundsWidth = Math.max(1, maxX - minX);
        const boundsHeight = Math.max(1, maxY - minY);
        const nextScale = Math.min(width / boundsWidth, height / boundsHeight);
        const mapContentW = boundsWidth * nextScale;
        const mapContentH = boundsHeight * nextScale;

        return {
            worldBounds: { x: minX, y: minY, w: boundsWidth, h: boundsHeight },
            scale: nextScale,
            offset: { x: (width - mapContentW) / 2, y: (height - mapContentH) / 2 },
        };
    }, [nodes, safeViewH, safeViewW, viewport.k, viewport.x, viewport.y]);

    const toMinimap = useCallback(
        (worldX: number, worldY: number) => {
            return {
                x: (worldX - worldBounds.x) * scale + offset.x,
                y: (worldY - worldBounds.y) * scale + offset.y,
            };
        },
        [offset.x, offset.y, scale, worldBounds.x, worldBounds.y],
    );

    const toWorld = useCallback(
        (minimapX: number, minimapY: number) => {
            return {
                x: (minimapX - offset.x) / Math.max(1e-6, scale) + worldBounds.x,
                y: (minimapY - offset.y) / Math.max(1e-6, scale) + worldBounds.y,
            };
        },
        [offset.x, offset.y, scale, worldBounds.x, worldBounds.y],
    );

    const viewportRect = useMemo(() => {
        const vx = -viewport.x / viewport.k;
        const vy = -viewport.y / viewport.k;
        const vw = safeViewW / viewport.k;
        const vh = safeViewH / viewport.k;
        const p1 = toMinimap(vx, vy);
        const p2 = toMinimap(vx + vw, vy + vh);

        return {
            x: p1.x,
            y: p1.y,
            w: Math.max(p2.x - p1.x, 4),
            h: Math.max(p2.y - p1.y, 4),
        };
    }, [safeViewH, safeViewW, toMinimap, viewport.k, viewport.x, viewport.y]);

    const updateViewportFromEvent = (event: React.PointerEvent) => {
        const rect = containerRef.current?.getBoundingClientRect();
        if (!rect || !rect.width || !rect.height) return;

        const clampedX = Math.min(Math.max(event.clientX - rect.left, 0), rect.width);
        const clampedY = Math.min(Math.max(event.clientY - rect.top, 0), rect.height);
        const world = toWorld(clampedX, clampedY);
        onViewportChange({
            x: safeViewW / 2 - world.x * viewport.k,
            y: safeViewH / 2 - world.y * viewport.k,
            k: viewport.k,
        });
    };

    return (
        <div
            data-canvas-no-zoom
            className="absolute bottom-24 left-6 z-50 overflow-hidden rounded-lg border shadow-2xl backdrop-blur-sm"
            style={{ width, height, background: theme.toolbar.panel, borderColor: theme.toolbar.border }}
        >
            <div
                ref={containerRef}
                className="relative h-full w-full cursor-crosshair"
                onPointerDown={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    try {
                        event.currentTarget.setPointerCapture(event.pointerId);
                    } catch {
                        /* synthetic pointer */
                    }
                    setIsDragging(true);
                    updateViewportFromEvent(event);
                }}
                onPointerMove={(event) => {
                    if (isDragging) updateViewportFromEvent(event);
                }}
                onPointerUp={() => setIsDragging(false)}
                onPointerCancel={() => setIsDragging(false)}
                onLostPointerCapture={() => setIsDragging(false)}
            >
                {nodes.map((node) => {
                    const nx = Number.isFinite(node.position.x) ? node.position.x : 0;
                    const ny = Number.isFinite(node.position.y) ? node.position.y : 0;
                    const nw = Number.isFinite(node.width) && node.width > 0 ? node.width : 1;
                    const nh = Number.isFinite(node.height) && node.height > 0 ? node.height : 1;
                    const pos = toMinimap(nx, ny);
                    const status = node.metadata?.status;
                    const isSelected = selectedNodeIds?.has(node.id);
                    const color =
                        status === "error"
                            ? "#ef4444"
                            : status === "loading"
                              ? "#f59e0b"
                              : isSelected
                                ? theme.node.activeStroke
                                : getNodeDefinition(node.type)?.minimapColor || theme.node.muted;
                    return (
                        <div
                            key={node.id}
                            className="absolute rounded-[1px]"
                            style={{
                                left: pos.x,
                                top: pos.y,
                                width: Math.max(nw * scale, 2),
                                height: Math.max(nh * scale, 2),
                                backgroundColor: color,
                                opacity: isSelected || status === "error" || status === "loading" ? 0.95 : 0.78,
                            }}
                        />
                    );
                })}
                <div
                    className="pointer-events-none absolute border"
                    style={{
                        left: viewportRect.x,
                        top: viewportRect.y,
                        width: viewportRect.w,
                        height: viewportRect.h,
                        borderColor: theme.node.activeStroke,
                        background: `color-mix(in srgb, ${theme.node.activeStroke} 9%, transparent)`,
                    }}
                />
            </div>
        </div>
    );
}
