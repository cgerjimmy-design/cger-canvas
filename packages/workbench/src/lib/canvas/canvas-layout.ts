import { CanvasNodeType, type CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";

export type AlignMode = "left" | "center-x" | "right" | "top" | "center-y" | "bottom";
export type DistributeAxis = "horizontal" | "vertical";
export type NodePositionPatch = { id: string; x: number; y: number };

function finite(value: number, fallback = 0) {
    return Number.isFinite(value) ? value : fallback;
}

function safeSpan(value: number, fallback = 240) {
    return Number.isFinite(value) && value > 0 ? value : fallback;
}

export type LayoutNodeLike = {
    readonly id: string;
    readonly type: string;
    readonly position: { readonly x: number; readonly y: number };
    readonly width: number;
    readonly height: number;
    readonly metadata?: { readonly groupId?: string };
};

/**
 * Exclude member nodes whose parent Group is also in the target set,
 * because `move_nodes` automatically translates a Group's member nodes by the Group's delta.
 */
export function resolveMovableUnits<T extends LayoutNodeLike>(nodes: ReadonlyArray<T>, targetIds?: ReadonlySet<string>): T[] {
    const scopeIds = targetIds ?? new Set(nodes.map((node) => node.id));
    const selectedGroups = new Set(
        nodes.filter((node) => node.type === CanvasNodeType.Group && scopeIds.has(node.id)).map((node) => node.id),
    );
    return nodes.filter((node) => {
        if (!scopeIds.has(node.id)) return false;
        const parentGroup = node.metadata?.groupId;
        if (parentGroup && selectedGroups.has(parentGroup)) return false;
        return true;
    });
}

export function alignCanvasNodes(
    nodes: ReadonlyArray<LayoutNodeLike>,
    selectedIds: ReadonlySet<string>,
    mode: AlignMode,
): NodePositionPatch[] {
    const units = resolveMovableUnits(nodes, selectedIds);
    if (units.length < 2) return [];

    let minLeft = Infinity;
    let maxRight = -Infinity;
    let minTop = Infinity;
    let maxBottom = -Infinity;
    for (const node of units) {
        const x = finite(node.position.x);
        const y = finite(node.position.y);
        const w = safeSpan(node.width);
        const h = safeSpan(node.height);
        minLeft = Math.min(minLeft, x);
        maxRight = Math.max(maxRight, x + w);
        minTop = Math.min(minTop, y);
        maxBottom = Math.max(maxBottom, y + h);
    }
    const centerX = (minLeft + maxRight) / 2;
    const centerY = (minTop + maxBottom) / 2;

    return units.flatMap((node) => {
        const curX = finite(node.position.x);
        const curY = finite(node.position.y);
        const w = safeSpan(node.width);
        const h = safeSpan(node.height);
        let x = curX;
        let y = curY;
        switch (mode) {
            case "left":
                x = minLeft;
                break;
            case "center-x":
                x = Math.round(centerX - w / 2);
                break;
            case "right":
                x = maxRight - w;
                break;
            case "top":
                y = minTop;
                break;
            case "center-y":
                y = Math.round(centerY - h / 2);
                break;
            case "bottom":
                y = maxBottom - h;
                break;
        }
        if (Math.abs(x - curX) < 0.5 && Math.abs(y - curY) < 0.5) return [];
        return [{ id: node.id, x, y }];
    });
}

export function distributeCanvasNodes(
    nodes: ReadonlyArray<LayoutNodeLike>,
    selectedIds: ReadonlySet<string>,
    axis: DistributeAxis,
): NodePositionPatch[] {
    const units = resolveMovableUnits(nodes, selectedIds);
    if (units.length < 3) return [];

    const isHorizontal = axis === "horizontal";
    const sorted = [...units].sort((a, b) => {
        const posA = isHorizontal ? finite(a.position.x) + safeSpan(a.width) / 2 : finite(a.position.y) + safeSpan(a.height) / 2;
        const posB = isHorizontal ? finite(b.position.x) + safeSpan(b.width) / 2 : finite(b.position.y) + safeSpan(b.height) / 2;
        return posA - posB || a.id.localeCompare(b.id);
    });

    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    const minEdge = isHorizontal ? finite(first.position.x) : finite(first.position.y);
    const maxEdge = isHorizontal
        ? finite(last.position.x) + safeSpan(last.width)
        : finite(last.position.y) + safeSpan(last.height);
    const totalSpan = sorted.reduce((sum, item) => sum + (isHorizontal ? safeSpan(item.width) : safeSpan(item.height)), 0);
    const outerSpan = maxEdge - minEdge;
    const gap = Math.max(24, (outerSpan - totalSpan) / (sorted.length - 1));

    let cursor = minEdge;
    const patches: NodePositionPatch[] = [];
    sorted.forEach((node, index) => {
        const curX = finite(node.position.x);
        const curY = finite(node.position.y);
        const span = isHorizontal ? safeSpan(node.width) : safeSpan(node.height);
        const nextCoord = index === 0 ? (isHorizontal ? curX : curY) : Math.round(cursor);
        cursor = nextCoord + span + gap;
        const x = isHorizontal ? nextCoord : curX;
        const y = isHorizontal ? curY : nextCoord;
        if (Math.abs(x - curX) >= 0.5 || Math.abs(y - curY) >= 0.5) {
            patches.push({ id: node.id, x, y });
        }
    });
    return patches;
}

export function autoArrangeCanvasNodes(
    nodes: ReadonlyArray<LayoutNodeLike>,
    connections: ReadonlyArray<{ readonly fromNodeId: string; readonly toNodeId: string }>,
    targetIds?: ReadonlySet<string>,
): NodePositionPatch[] {
    const effectiveTargetIds =
        targetIds && targetIds.size >= 2
            ? targetIds
            : new Set(
                  nodes
                      .filter((node) => {
                          const groupId = node.metadata?.groupId;
                          return !groupId || !nodes.some((g) => g.id === groupId && g.type === CanvasNodeType.Group);
                      })
                      .map((node) => node.id),
              );
    const units = resolveMovableUnits(nodes, effectiveTargetIds);
    if (units.length < 2) return [];

    const unitIds = new Set(units.map((u) => u.id));
    // Map each node (including group members) to its representative movable unit ID.
    const nodeToUnit = new Map<string, string>();
    for (const node of nodes) {
        if (unitIds.has(node.id)) nodeToUnit.set(node.id, node.id);
        else if (node.metadata?.groupId && unitIds.has(node.metadata.groupId)) {
            nodeToUnit.set(node.id, node.metadata.groupId);
        }
    }

    const outgoing = new Map<string, Set<string>>();
    const incoming = new Map<string, Set<string>>();
    for (const unit of units) {
        outgoing.set(unit.id, new Set());
        incoming.set(unit.id, new Set());
    }
    for (const edge of connections) {
        const fromUnit = nodeToUnit.get(edge.fromNodeId);
        const toUnit = nodeToUnit.get(edge.toNodeId);
        if (!fromUnit || !toUnit || fromUnit === toUnit) continue;
        outgoing.get(fromUnit)!.add(toUnit);
        incoming.get(toUnit)!.add(fromUnit);
    }

    const anchorX = Math.round(Math.min(...units.map((u) => finite(u.position.x))));
    const anchorY = Math.round(Math.min(...units.map((u) => finite(u.position.y))));
    const colGap = 112;
    const rowGap = 56;

    const connectedUnits = units.filter((u) => (outgoing.get(u.id)?.size ?? 0) > 0 || (incoming.get(u.id)?.size ?? 0) > 0);
    const isolatedUnits = units.filter((u) => !connectedUnits.includes(u));

    const targetPositions = new Map<string, { x: number; y: number }>();
    let workflowBottom = anchorY;

    if (connectedUnits.length > 0) {
        const inDegree = new Map<string, number>();
        const rank = new Map<string, number>();
        for (const u of connectedUnits) {
            inDegree.set(u.id, incoming.get(u.id)!.size);
            rank.set(u.id, 0);
        }
        const byOriginalPos = (a: LayoutNodeLike, b: LayoutNodeLike) =>
            finite(a.position.y) - finite(b.position.y) || finite(a.position.x) - finite(b.position.x) || a.id.localeCompare(b.id);
        const unitById = new Map(connectedUnits.map((u) => [u.id, u]));
        const queue = connectedUnits
            .filter((u) => (inDegree.get(u.id) ?? 0) === 0)
            .sort(byOriginalPos)
            .map((u) => u.id);
        const visited = new Set<string>(queue);

        let head = 0;
        while (head < queue.length || visited.size < connectedUnits.length) {
            if (head >= queue.length) {
                // Break cycles deterministically by picking the remaining node with smallest original X/Y.
                const fallback = connectedUnits
                    .filter((u) => !visited.has(u.id))
                    .sort((a, b) => finite(a.position.x) - finite(b.position.x) || finite(a.position.y) - finite(b.position.y))[0];
                if (!fallback) break;
                visited.add(fallback.id);
                queue.push(fallback.id);
            }
            const currentId = queue[head++];
            const currentRank = rank.get(currentId) ?? 0;
            for (const nextId of outgoing.get(currentId) ?? []) {
                if (!visited.has(nextId)) {
                    rank.set(nextId, Math.max(rank.get(nextId) ?? 0, currentRank + 1));
                }
                const rem = (inDegree.get(nextId) ?? 1) - 1;
                inDegree.set(nextId, rem);
                if (rem <= 0 && !visited.has(nextId)) {
                    visited.add(nextId);
                    queue.push(nextId);
                }
            }
        }

        const columns = new Map<number, LayoutNodeLike[]>();
        let maxRank = 0;
        for (const u of connectedUnits) {
            const r = rank.get(u.id) ?? 0;
            maxRank = Math.max(maxRank, r);
            const list = columns.get(r) ?? [];
            list.push(u);
            columns.set(r, list);
        }

        const orderIndex = new Map<string, number>();
        for (let r = 0; r <= maxRank; r++) {
            const list = columns.get(r);
            if (!list) continue;
            list.sort((a, b) => {
                const parentsA = [...(incoming.get(a.id) ?? [])].filter((id) => orderIndex.has(id));
                const parentsB = [...(incoming.get(b.id) ?? [])].filter((id) => orderIndex.has(id));
                const baryA = parentsA.length ? parentsA.reduce((s, id) => s + orderIndex.get(id)!, 0) / parentsA.length : Infinity;
                const baryB = parentsB.length ? parentsB.reduce((s, id) => s + orderIndex.get(id)!, 0) / parentsB.length : Infinity;
                if (baryA !== baryB) return baryA - baryB;
                return byOriginalPos(a, b);
            });
            list.forEach((u, idx) => orderIndex.set(u.id, idx));
        }

        let curX = anchorX;
        for (let r = 0; r <= maxRank; r++) {
            const list = columns.get(r);
            if (!list?.length) continue;
            let curY = anchorY;
            let colWidth = 0;
            for (const u of list) {
                const w = safeSpan(unitById.get(u.id)!.width);
                const h = safeSpan(unitById.get(u.id)!.height);
                targetPositions.set(u.id, { x: Math.round(curX), y: Math.round(curY) });
                curY += h + rowGap;
                colWidth = Math.max(colWidth, w);
                workflowBottom = Math.max(workflowBottom, curY);
            }
            curX += colWidth + colGap;
        }
    }

    if (isolatedUnits.length > 0) {
        const sortedIsolated = [...isolatedUnits].sort(
            (a, b) => finite(a.position.y) - finite(b.position.y) || finite(a.position.x) - finite(b.position.x) || a.id.localeCompare(b.id),
        );
        const cols = Math.max(1, Math.ceil(Math.sqrt(sortedIsolated.length)));
        const startY = connectedUnits.length > 0 ? workflowBottom + rowGap : anchorY;
        const colWidths = Array.from({ length: cols }, (_, c) => {
            let maxW = 0;
            for (let i = c; i < sortedIsolated.length; i += cols) maxW = Math.max(maxW, safeSpan(sortedIsolated[i].width));
            return maxW;
        });
        const colOffsets: number[] = [];
        let accX = anchorX;
        for (let c = 0; c < cols; c++) {
            colOffsets.push(accX);
            accX += colWidths[c] + 72;
        }
        let curY = startY;
        for (let rowStart = 0; rowStart < sortedIsolated.length; rowStart += cols) {
            let rowHeight = 0;
            for (let c = 0; c < cols && rowStart + c < sortedIsolated.length; c++) {
                const node = sortedIsolated[rowStart + c];
                targetPositions.set(node.id, { x: Math.round(colOffsets[c]), y: Math.round(curY) });
                rowHeight = Math.max(rowHeight, safeSpan(node.height));
            }
            curY += rowHeight + rowGap;
        }
    }

    return units.flatMap((node) => {
        const next = targetPositions.get(node.id);
        if (!next) return [];
        const curX = finite(node.position.x);
        const curY = finite(node.position.y);
        if (Math.abs(next.x - curX) < 0.5 && Math.abs(next.y - curY) < 0.5) return [];
        return [{ id: node.id, x: next.x, y: next.y }];
    });
}
