import { positionedSnapshot } from "@infinite-canvas/plugin-sdk/readonly-snapshot";
import type { CanvasConnection, CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";

type Bounds = { left: number; top: number; right: number; bottom: number };
type Edge = { connection: CanvasConnection; from: CanvasNodeData; to: CanvasNodeData };

type Translation = { dx: number; dy: number; moves: (id: string) => boolean };

const cellSize = 1024;

function cells(bounds: Bounds) {
    const x = Math.floor(bounds.left / cellSize);
    const y = Math.floor(bounds.top / cellSize);
    const lastX = Math.floor(bounds.right / cellSize);
    const lastY = Math.floor(bounds.bottom / cellSize);
    const count = (lastX - x + 1) * (lastY - y + 1);
    if (![x, y, lastX, lastY].every(Number.isSafeInteger) || lastX < x || lastY < y || count > 64) return null;
    return { x, y, lastX, lastY };
}

function overlaps(item: Bounds, view: Bounds) {
    return item.right > view.left && item.left < view.right && item.bottom > view.top && item.top < view.bottom;
}

// Keep oversized groups and long links in a separate list. A very wide view
// uses a linear scan instead of enumerating an unbounded range of cells.
function index<T>(items: T[], boundsOf: (item: T) => Bounds) {
    // A full-scene move invalidates every cell. For medium-sized item lists
    // a dense bounds scan avoids rebuilding thousands of buckets on release.
    // Float64 preserves the exact coordinate comparisons used by the grid.
    if (items.length <= 20000) {
        const boxes = new Float64Array(items.length * 4);
        for (let i = 0; i < items.length; i++) {
            const box = boundsOf(items[i]);
            boxes[i * 4] = box.left;
            boxes[i * 4 + 1] = box.top;
            boxes[i * 4 + 2] = box.right;
            boxes[i * 4 + 3] = box.bottom;
        }
        return (view: Bounds) => {
            const visible: T[] = [];
            for (let i = 0; i < boxes.length; i += 4) {
                if (boxes[i + 2] > view.left && boxes[i] < view.right &&
                    boxes[i + 3] > view.top && boxes[i + 1] < view.bottom) visible.push(items[i / 4]);
            }
            return visible;
        };
    }
    const bounds = items.map(boundsOf);
    const grid = new Map<string, number[]>();
    const large: number[] = [];
    bounds.forEach((box, i) => {
        const range = cells(box);
        if (!range) {
            large.push(i);
            return;
        }
        for (let x = range.x; x <= range.lastX; x++) {
            for (let y = range.y; y <= range.lastY; y++) {
                const key = x + ":" + y;
                const bucket = grid.get(key);
                if (bucket) bucket.push(i);
                else grid.set(key, [i]);
            }
        }
    });
    return (view: Bounds) => {
        const range = cells(view);
        if (!range) return items.filter((_, i) => overlaps(bounds[i], view));
        const visible = new Set<number>();
        for (const i of large) if (overlaps(bounds[i], view)) visible.add(i);
        for (let x = range.x; x <= range.lastX; x++) {
            for (let y = range.y; y <= range.lastY; y++) {
                const bucket = grid.get(x + ":" + y);
                if (!bucket) continue;
                for (const i of bucket) if (overlaps(bounds[i], view)) visible.add(i);
            }
        }
        // Preserve stacking and hit-test order across cell boundaries.
        return [...visible].sort((a, b) => a - b).map((i) => items[i]);
    };
}

function edgeBounds(from: CanvasNodeData, to: CanvasNodeData): Bounds {
    const startX = from.position.x + from.width;
    const startY = from.position.y + from.height / 2;
    const endX = to.position.x;
    const endY = to.position.y + to.height / 2;
    return linkBounds(startX, startY, endX, endY);
}

function linkBounds(startX: number, startY: number, endX: number, endY: number): Bounds {
    const curvature = Math.max(Math.abs(endX - startX) * 0.5, 50);
    return {
        left: Math.min(startX, endX - curvature),
        right: Math.max(startX + curvature, endX),
        top: Math.min(startY, endY),
        bottom: Math.max(startY, endY),
    };
}

export function createVisibleScene(nodes: CanvasNodeData[], connections: CanvasConnection[], nodeById: Map<string, CanvasNodeData>, editing = false) {
    const scanNodes = (view: Bounds) => nodes.filter((node) =>
        node.position.x + node.width > view.left && node.position.x < view.right &&
        node.position.y + node.height > view.top && node.position.y < view.bottom);
    // Preview coordinates change every frame. Only allocate edge records
    // for the links that actually intersect the viewport.
    if (editing) {
        return (view: Bounds) => {
            const visibleConnections: Edge[] = [];
            for (const connection of connections) {
                const from = nodeById.get(connection.fromNodeId);
                const to = nodeById.get(connection.toNodeId);
                if (from && to && overlaps(edgeBounds(from, to), view)) {
                    visibleConnections.push({ connection, from, to });
                }
            }
            return {
                visibleNodes: scanNodes(view),
                visibleConnections,
            };
        };
    }
    const edges: Edge[] = [];
    for (const connection of connections) {
        const from = nodeById.get(connection.fromNodeId);
        const to = nodeById.get(connection.toNodeId);
        if (from && to) edges.push({ connection, from, to });
    }

    // A partial move changes the curvature of links across the selection.
    // Test both endpoints at their exact coordinates before allocating any
    // translated nodes, keeping stationary nodes and their render identity.
    const translated = (view: Bounds, { dx, dy, moves }: Translation) => {
        const visibleNodes: CanvasNodeData[] = [];
        const visibleConnections: Edge[] = [];
        const shifted = new Map<string, CanvasNodeData>();
        const move = (node: CanvasNodeData) => {
            if (!moves(node.id)) return node;
            let next = shifted.get(node.id);
            if (!next) {
                next = positionedSnapshot(node, node.position.x + dx, node.position.y + dy);
                shifted.set(node.id, next);
            }
            return next;
        };
        for (const node of nodes) {
            const moving = moves(node.id);
            const x = moving ? node.position.x + dx : node.position.x;
            const y = moving ? node.position.y + dy : node.position.y;
            if (x + node.width > view.left && x < view.right && y + node.height > view.top && y < view.bottom)
                visibleNodes.push(move(node));
        }
        for (const { connection, from, to } of edges) {
            const movingFrom = moves(from.id);
            const movingTo = moves(to.id);
            const startX = (movingFrom ? from.position.x + dx : from.position.x) + from.width;
            const startY = (movingFrom ? from.position.y + dy : from.position.y) + from.height / 2;
            const endX = movingTo ? to.position.x + dx : to.position.x;
            const endY = (movingTo ? to.position.y + dy : to.position.y) + to.height / 2;
            if (overlaps(linkBounds(startX, startY, endX, endY), view))
                visibleConnections.push({ connection, from: move(from), to: move(to) });
        }
        return { visibleNodes, visibleConnections };
    };

    if (nodes.length + edges.length < 2000) {
        return (view: Bounds, shift?: Translation) => shift ? translated(view, shift) : ({
            visibleNodes: scanNodes(view),
            visibleConnections: edges.filter((edge) => overlaps(edgeBounds(edge.from, edge.to), view)),
        });
    }

    const queryNodes = index(nodes, ({ position, width, height }) => ({
        left: position.x, top: position.y, right: position.x + width, bottom: position.y + height,
    }));
    const queryEdges = index(edges, ({ from, to }) => edgeBounds(from, to));
    return (view: Bounds, shift?: Translation) => shift ? translated(view, shift) : ({
        visibleNodes: queryNodes(view), visibleConnections: queryEdges(view),
    });
}
