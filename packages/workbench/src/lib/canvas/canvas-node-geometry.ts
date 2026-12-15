import { CanvasNodeType, type CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import { type ConnectionHandle, type ViewportTransform } from "@workbench/types/canvas";

export function getConnectionTargetAnchor(node: CanvasNodeData, current: ConnectionHandle) {
    return {
        x: current.handleType === "source" ? node.position.x : node.position.x + node.width,
        y: node.position.y + node.height / 2,
    };
}

export function normalizeConnection(firstNodeId: string, secondNodeId: string, nodes: CanvasNodeData[], firstHandleType: "source" | "target") {
    const first = nodes.find((node) => node.id === firstNodeId);
    const second = nodes.find((node) => node.id === secondNodeId);
    if (!first || !second || first.id === second.id) return null;
    const [from, to] = firstHandleType === "source" ? [first, second] : [second, first];
    return to.type === CanvasNodeType.Group ? null : { fromNodeId: from.id, toNodeId: to.id };
}

export type FocusFrame = {
    // Screen-space room taken above/below the node by open overlays (hover toolbar, prompt panel), gaps included.
    above?: number;
    below?: number;
    // Fixed chrome covering the bottom edge of the canvas (dock), excluded from the usable area.
    bottomInset?: number;
};

// Viewport that centers the node (plus any open overlay above/below) in the usable canvas area, zoomed so the
// whole thing fits (the node itself is kept within 60% of the viewport). When an overlay is open below the node,
// the remaining space is split 3:1 so the panel sits closer to the bottom dock (half the usual bottom gap).
export function focusViewportForNode(node: Pick<CanvasNodeData, "position" | "width" | "height">, size: { width: number; height: number }, frame: FocusFrame = {}): ViewportTransform {
    const safeViewW = Number.isFinite(size.width) && size.width > 0 ? size.width : 1200;
    const safeViewH = Number.isFinite(size.height) && size.height > 0 ? size.height : 720;
    const safeNodeW = Number.isFinite(node.width) && node.width > 0 ? node.width : 240;
    const safeNodeH = Number.isFinite(node.height) && node.height > 0 ? node.height : 180;
    const safeNodeX = Number.isFinite(node.position.x) ? node.position.x : 0;
    const safeNodeY = Number.isFinite(node.position.y) ? node.position.y : 0;
    const above = Number.isFinite(frame.above) ? (frame.above ?? 0) : 0;
    const below = Number.isFinite(frame.below) ? (frame.below ?? 0) : 0;
    const bottomInset = Number.isFinite(frame.bottomInset) ? (frame.bottomInset ?? 0) : 0;
    const usableBottom = Math.max(120, safeViewH - bottomInset);
    const nodeCenterX = safeNodeX + safeNodeW / 2;
    const nodeCenterY = safeNodeY + safeNodeH / 2;
    const verticalRoom = Math.max(40, usableBottom * 0.92 - above - below);
    const candidateK = Math.min((safeViewW * 0.6) / safeNodeW, (safeViewH * 0.6) / safeNodeH, verticalRoom / safeNodeH);
    const k = Math.min(Math.max(Number.isFinite(candidateK) && candidateK > 0 ? candidateK : 1, 0.05), 1);
    const groupHeight = above + safeNodeH * k + below;
    const slack = usableBottom - groupHeight;
    const groupTop = slack * (below > 0 && slack > 0 ? 0.75 : 0.5);
    return {
        x: safeViewW / 2 - nodeCenterX * k,
        y: groupTop + groupHeight / 2 - nodeCenterY * k - (below - above) / 2,
        k,
    };
}

export function fitViewportForNodes(
    nodes: ReadonlyArray<Pick<CanvasNodeData, "position" | "width" | "height">>,
    size: { width: number; height: number },
    options: { padding?: number; maxScale?: number; bottomInset?: number } = {},
): ViewportTransform {
    const safeViewW = Number.isFinite(size.width) && size.width > 0 ? size.width : 1200;
    const safeViewH = Number.isFinite(size.height) && size.height > 0 ? size.height : 720;
    const bottomInset = Number.isFinite(options.bottomInset) ? Math.max(0, options.bottomInset ?? 0) : 0;
    const usableH = Math.max(120, safeViewH - bottomInset);
    const padding = Number.isFinite(options.padding) ? Math.max(16, options.padding ?? 72) : 72;
    const maxScale = Number.isFinite(options.maxScale) && (options.maxScale ?? 0) > 0 ? (options.maxScale ?? 1.25) : 1.25;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const node of nodes) {
        const x = Number.isFinite(node.position.x) ? node.position.x : 0;
        const y = Number.isFinite(node.position.y) ? node.position.y : 0;
        const w = Number.isFinite(node.width) && node.width > 0 ? node.width : 240;
        const h = Number.isFinite(node.height) && node.height > 0 ? node.height : 180;
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x + w);
        maxY = Math.max(maxY, y + h);
    }
    if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(maxX) || !Number.isFinite(maxY)) {
        return { x: safeViewW / 2, y: usableH / 2, k: 1 };
    }
    const contentW = Math.max(1, maxX - minX);
    const contentH = Math.max(1, maxY - minY);
    const availW = Math.max(64, safeViewW - padding * 2);
    const availH = Math.max(64, usableH - padding * 2);
    const rawK = Math.min(availW / contentW, availH / contentH, maxScale);
    const k = Math.min(Math.max(Number.isFinite(rawK) && rawK > 0 ? rawK : 1, 0.05), 5);
    const centerX = (minX + maxX) / 2;
    const centerY = (minY + maxY) / 2;
    return {
        x: safeViewW / 2 - centerX * k,
        y: usableH / 2 - centerY * k,
        k,
    };
}
