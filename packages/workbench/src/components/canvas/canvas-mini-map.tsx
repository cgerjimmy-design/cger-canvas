import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

import { sanitizeViewport } from "@workbench/lib/canvas/canvas-session";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { getNodeDefinition, useNodeRegistryVersion } from "@workbench/lib/canvas/node-registry";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { type CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import { type ViewportTransform } from "@workbench/types/canvas";

const MAP_WIDTH = 240;
const MAP_HEIGHT = 160;
const CANVAS_THRESHOLD = 1000;

type Translation = { dx: number; dy: number; moves?: (id: string) => boolean };
type Mark = { id: string; x: number; y: number; width: number; height: number; color: string; opacity: number };

function usePixelRatio() {
    const [ratio, setRatio] = useState(() => window.devicePixelRatio || 1);
    useLayoutEffect(() => {
        const query = window.matchMedia(`(resolution: ${ratio}dppx)`);
        const update = () => setRatio(window.devicePixelRatio || 1);
        query.addEventListener("change", update);
        update();
        return () => query.removeEventListener("change", update);
    }, [ratio]);
    return ratio;
}

function CanvasMarks({ marks, moves, dx, dy, scale, left, top, offsetX, offsetY }: {
    marks: Mark[];
    moves?: (id: string) => boolean;
    dx: number;
    dy: number;
    scale: number;
    left: number;
    top: number;
    offsetX: number;
    offsetY: number;
}) {
    const ref = useRef<HTMLCanvasElement>(null);
    const ratio = usePixelRatio();
    const appearance = useThemeStore(state => state.appearance);
    const pixelWidth = Math.round(MAP_WIDTH * ratio);
    const pixelHeight = Math.round(MAP_HEIGHT * ratio);
    const palette = useMemo(() => new Set(marks.map(mark => mark.color)), [marks]);
    const colors = useRef(new Map<string, string>());
    useLayoutEffect(() => {
        const canvas = ref.current!;
        const sample = document.createElement("span");
        // Resolve theme variables and plugin CSS colors in the same scope as
        // the original marks, once per palette, never during a drag frame.
        canvas.appendChild(sample);
        colors.current.clear();
        for (const color of palette) {
            sample.style.backgroundColor = "";
            sample.style.backgroundColor = color;
            colors.current.set(color, getComputedStyle(sample).backgroundColor);
        }
        sample.remove();
    }, [palette, appearance]);
    useLayoutEffect(() => {
        const ctx = ref.current!.getContext("2d");
        if (!ctx) return;
        ctx.setTransform(pixelWidth / MAP_WIDTH, 0, 0, pixelHeight / MAP_HEIGHT, 0, 0);
        ctx.clearRect(0, 0, MAP_WIDTH, MAP_HEIGHT);
        let previousColor = "";
        for (const mark of marks) {
            const moving = !moves || moves(mark.id);
            const x = ((moving ? mark.x + dx : mark.x) - left) * scale + offsetX;
            const y = ((moving ? mark.y + dy : mark.y) - top) * scale + offsetY;
            if (mark.color !== previousColor) {
                ctx.fillStyle = colors.current.get(mark.color)!;
                previousColor = mark.color;
            }
            if (ctx.globalAlpha !== mark.opacity) ctx.globalAlpha = mark.opacity;
            ctx.beginPath();
            ctx.roundRect(x, y, Math.max(mark.width * scale, 2), Math.max(mark.height * scale, 2), 1);
            ctx.fill();
        }
    }, [marks, moves, dx, dy, scale, left, top, offsetX, offsetY, pixelWidth, pixelHeight, appearance]);
    return <canvas ref={ref} width={pixelWidth} height={pixelHeight} className="absolute left-0 top-0 pointer-events-none" style={{ width: MAP_WIDTH, height: MAP_HEIGHT }} />;
}

export function Minimap({
    nodes,
    translation,
    selectedNodeIds,
    viewport: rawViewport,
    viewportSize,
    onViewportChange,
}: {
    nodes: CanvasNodeData[];
    translation?: Translation | null;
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
    const width = MAP_WIDTH;
    const height = MAP_HEIGHT;
    const registryVersion = useNodeRegistryVersion(state => state.version);
    const { dx = 0, dy = 0, moves } = translation ?? {};
    const marks = useMemo(() => {
        const colors = new Map<string, string>();
        return nodes.map((node): Mark => {
            const status = node.metadata?.status;
            const selected = selectedNodeIds?.has(node.id);
            let color = status === "error" ? "#ef4444" : status === "loading" ? "#f59e0b" : selected ? theme.node.activeStroke : colors.get(node.type);
            if (!color) {
                color = getNodeDefinition(node.type)?.minimapColor || theme.node.muted;
                colors.set(node.type, color);
            }
            return {
                id: node.id,
                x: Number.isFinite(node.position.x) ? node.position.x : 0,
                y: Number.isFinite(node.position.y) ? node.position.y : 0,
                width: Number.isFinite(node.width) && node.width > 0 ? node.width : 1,
                height: Number.isFinite(node.height) && node.height > 0 ? node.height : 1,
                color,
                opacity: selected || status === "error" || status === "loading" ? 0.95 : 0.78,
            };
        });
    }, [nodes, selectedNodeIds, theme, registryVersion]);

    const nodeBounds = useMemo(() => {
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const mark of marks) {
            const moving = !moves || moves(mark.id);
            const nx = moving ? mark.x + dx : mark.x;
            const ny = moving ? mark.y + dy : mark.y;
            const { width: nw, height: nh } = mark;
            minX = Math.min(minX, nx);
            minY = Math.min(minY, ny);
            maxX = Math.max(maxX, nx + nw);
            maxY = Math.max(maxY, ny + nh);
        }

        return { minX, minY, maxX, maxY };
    }, [marks, moves, dx, dy]);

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

        const minX = Math.min(vx, nodeBounds.minX) - 400;
        const minY = Math.min(vy, nodeBounds.minY) - 400;
        const maxX = Math.max(vx + vw, nodeBounds.maxX) + 400;
        const maxY = Math.max(vy + vh, nodeBounds.maxY) + 400;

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
    }, [nodes.length, nodeBounds, safeViewH, safeViewW, viewport.k, viewport.x, viewport.y]);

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

    const elements = useMemo(() => {
        if (marks.length >= CANVAS_THRESHOLD) return null;
        return marks.map(mark => {
            const moving = !moves || moves(mark.id);
            const pos = toMinimap(moving ? mark.x + dx : mark.x, moving ? mark.y + dy : mark.y);
            return (
                <div
                    key={mark.id}
                    className="absolute rounded-[1px]"
                    style={{
                        left: pos.x,
                        top: pos.y,
                        width: Math.max(mark.width * scale, 2),
                        height: Math.max(mark.height * scale, 2),
                        backgroundColor: mark.color,
                        opacity: mark.opacity,
                    }}
                />
            );
        });
    }, [marks, moves, dx, dy, scale, toMinimap]);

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
                {elements ?? <CanvasMarks
                    marks={marks} moves={moves} dx={dx} dy={dy} scale={scale}
                    left={worldBounds.x} top={worldBounds.y} offsetX={offset.x} offsetY={offset.y}
                />}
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
