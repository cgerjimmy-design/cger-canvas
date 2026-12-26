import { nanoid } from "nanoid";
import type { ReadonlyCanvasConnection, ReadonlyCanvasNode } from "@infinite-canvas/plugin-sdk";
import { nodeBounds } from "@infinite-canvas/shared/canvas/ops/groups";
import type { CanvasDocumentOp } from "@infinite-canvas/shared/canvas/ops/apply";
import { CanvasNodeType, type CanvasNodeData, type Position } from "@infinite-canvas/shared/canvas/schema/canvas";
import { hasNodeMedia } from "@workbench/lib/media-source";
import { createCanvasNode } from "./canvas-node-factory";
import { getNodeDefinition, getNodeSpec, readNodeResource } from "./node-registry";
import { bindMentions, mentionLabel, type MentionMediaKind } from "./linked-media";

const zhNaturalCollator = new Intl.Collator("zh-Hans-CN", {
    numeric: true,
    sensitivity: "base",
});

const CN_DIGITS: Record<string, number> = {
    零: 0,
    〇: 0,
    一: 1,
    二: 2,
    两: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    七: 7,
    八: 8,
    九: 9,
};

const CN_NUM_TOKEN_RE =
    /(?:[一二三四五六七八九]百(?:[零〇][一二三四五六七八九]|[一二三四五六七八九]十[一二三四五六七八九]?|十[一二三四五六七八九]?)?|[一二三四五六七八九]十[一二三四五六七八九]?|十[一二三四五六七八九]?|[零〇]+[一二三四五六七八九]|[一二三四五六七八九两])/gu;

export function chineseNumeralToNumber(token: string): number | null {
    if (!token) return null;
    let remaining = token;
    let total = 0;

    const hundredIdx = remaining.indexOf("百");
    if (hundredIdx >= 0) {
        const hChar = remaining.slice(0, hundredIdx);
        const hVal = CN_DIGITS[hChar];
        if (!hVal) return null;
        total += hVal * 100;
        remaining = remaining.slice(hundredIdx + 1).replace(/^[零〇]+/, "");
        if (!remaining) return total;
    } else {
        remaining = remaining.replace(/^[零〇]+/, "");
        if (!remaining) return 0;
    }

    const tenIdx = remaining.indexOf("十");
    if (tenIdx >= 0) {
        const tChar = remaining.slice(0, tenIdx);
        const tVal = tChar ? CN_DIGITS[tChar] : 1;
        if (tVal === undefined || tVal < 1) return null;
        total += tVal * 10;
        const oChar = remaining.slice(tenIdx + 1);
        if (oChar) {
            const oVal = CN_DIGITS[oChar];
            if (oVal === undefined) return null;
            total += oVal;
        }
        return total;
    }

    if (remaining.length === 1 && CN_DIGITS[remaining] !== undefined) {
        return total + CN_DIGITS[remaining];
    }
    return null;
}

export function extractFileBaseName(rawName: string): string {
    const trimmed = rawName.trim().replace(/^["']+|["']+$/g, "");
    if (!trimmed) return "";
    const withoutTrailing = trimmed.replace(/[/\\]+$/, "");
    if (!withoutTrailing) return trimmed;
    const parts = withoutTrailing.split(/[/\\]/).filter(Boolean);
    const last = parts.at(-1)?.trim() ?? "";
    return last || withoutTrailing;
}

function toHalfWidthDigits(value: string): string {
    return value.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
}

function stripMediaExtension(name: string): string {
    const base = extractFileBaseName(name);
    const match = /^(.+)\.([A-Za-z0-9]{1,8})$/.exec(base);
    return match && match[1].trim() ? match[1].trim() : base;
}

export function normalizeNaturalSortKey(name: string): string {
    const stem = toHalfWidthDigits(stripMediaExtension(name));
    // 将中文序号（如 图一、图十、图二十、第一镜）转为阿拉伯数字，同时归一化前导零（01 -> 1）供 numeric Collator 精确比较
    const withArabic = stem.replace(CN_NUM_TOKEN_RE, (token) => {
        const parsed = chineseNumeralToNumber(token);
        return parsed !== null ? String(parsed) : token;
    });
    return withArabic.replace(/0+(\d+)/g, "$1");
}

function naturalNameKey(name: string) {
    const base = extractFileBaseName(name);
    return { base, normalized: normalizeNaturalSortKey(base), stem: stripMediaExtension(base) };
}

function compareNaturalKeys(a: ReturnType<typeof naturalNameKey>, b: ReturnType<typeof naturalNameKey>) {
    return zhNaturalCollator.compare(a.normalized, b.normalized)
        || zhNaturalCollator.compare(a.stem, b.stem)
        || zhNaturalCollator.compare(a.base, b.base);
}

export function compareNaturalNames(a: string, b: string): number {
    return compareNaturalKeys(naturalNameKey(a), naturalNameKey(b));
}

export function sortFilesNaturally<T extends { name: string }>(files: readonly T[]): T[] {
    return files
        .map((file, index) => ({ file, index, key: naturalNameKey(file.name) }))
        .sort((a, b) => compareNaturalKeys(a.key, b.key) || a.index - b.index)
        .map((entry) => entry.file);
}

const GENERIC_DEFAULT_TITLES = new Set([
    "",
    "节点",
    "未命名节点",
    "图片",
    "视频",
    "音频",
    "文本",
    "组",
    "画布图片",
    "画布视频",
    "画布音频",
    "画布文本",
    "generated image",
    "assistant text",
]);

export function isGenericNodeTitle(title: string | undefined): boolean {
    return GENERIC_DEFAULT_TITLES.has((title ?? "").trim().toLowerCase());
}

export type SortableNodeLike = {
    readonly id: string;
    readonly title?: string;
    readonly type: string;
    readonly position: { readonly x: number; readonly y: number };
};

function mediaNameKey(node: SortableNodeLike) {
    return isGenericNodeTitle(node.title) ? null : naturalNameKey(node.title ?? "");
}

function compareMediaKeys(a: SortableNodeLike, b: SortableNodeLike, keyA: ReturnType<typeof mediaNameKey>, keyB: ReturnType<typeof mediaNameKey>) {
    if (keyA && keyB) {
        const byName = compareNaturalKeys(keyA, keyB);
        if (byName !== 0) return byName;
    } else if (keyA || keyB) {
        return keyA ? -1 : 1;
    }
    // 标题相同或均为默认无标题节点时，回退画布阅读序（上→下，同行 24px 容差内左→右）
    const dy = a.position.y - b.position.y;
    if (Math.abs(dy) > 24) return dy;
    const dx = a.position.x - b.position.x;
    if (Math.abs(dx) > 1) return dx;
    return a.id.localeCompare(b.id);
}

export function compareCanvasMediaNodes(a: SortableNodeLike, b: SortableNodeLike): number {
    return compareMediaKeys(a, b, mediaNameKey(a), mediaNameKey(b));
}

export function sortCanvasMediaNodes<T extends SortableNodeLike>(nodes: readonly T[]): T[] {
    return nodes
        .map((node, index) => ({ node, index, key: mediaNameKey(node) }))
        .sort((a, b) => compareMediaKeys(a.node, b.node, a.key, b.key) || a.index - b.index)
        .map((entry) => entry.node);
}

export function isMediaResourceNode(node: ReadonlyCanvasNode, allNodes: readonly ReadonlyCanvasNode[]): boolean {
    if (node.metadata?.status === "loading") return false;
    if (node.type === CanvasNodeType.Image || node.type === CanvasNodeType.Video || node.type === CanvasNodeType.Audio) {
        return hasNodeMedia(node);
    }
    if (node.type === CanvasNodeType.Text) {
        return Boolean(node.metadata?.content?.trim());
    }
    if (node.type === CanvasNodeType.Group) {
        return allNodes.some((child) => child.metadata?.groupId === node.id && isMediaResourceNode(child, allNodes));
    }
    const resource = readNodeResource(node, "render");
    return Boolean(resource && (resource.storageKey || resource.url || resource.text));
}

export function isGenerationCapableNode(node: ReadonlyCanvasNode): boolean {
    if (node.type === CanvasNodeType.Group) return false;
    if (
        node.type === CanvasNodeType.Video ||
        node.type === CanvasNodeType.Image ||
        node.type === CanvasNodeType.Audio ||
        node.type === CanvasNodeType.Text
    ) {
        return true;
    }
    return Boolean(getNodeDefinition(node.type)?.useBuiltinPanel);
}

export type MediaLinkingPlan =
    | { mode: "none" }
    | { mode: "link-existing"; sources: ReadonlyCanvasNode[]; targets: ReadonlyCanvasNode[] }
    | { mode: "create-target"; sources: ReadonlyCanvasNode[] };

/**
 * 智能识别选区中的「媒体素材源节点」与「目标生成节点」：
 * 1. 空/待生成/报错的生成节点天然作为目标节点，其余有内容的图片/视频/音频/文本节点作为源素材；
 * 2. 若全部已有内容，但选区同时包含图片/音频素材与具有草稿提示词/已有入边或唯一的视频生成节点，则将该生成节点识别为目标；
 * 3. 若选区纯粹为若干媒体素材节点，则支持一键新建视频/图片节点并按命名排序连入。
 */
// Menu availability and counts depend only on membership. Resolve the
// same candidates as execution without sorting the entire selection on render.
export function classifyMediaLinking(
    allNodes: readonly ReadonlyCanvasNode[],
    connections: readonly ReadonlyCanvasConnection[],
    selectedIds: ReadonlySet<string>,
): MediaLinkingPlan {
    const selected = allNodes.filter((n) => selectedIds.has(n.id));
    if (!selected.length) return { mode: "none" };

    // A valid canvas has no nested groups. Resolve selected groups' media once,
    // preserving the original order of the selection.
    const selectedGroups = new Set(selected.filter((n) => n.type === CanvasNodeType.Group).map((n) => n.id));
    const groupsWithMedia = new Set<string>();
    if (selectedGroups.size) {
        for (const child of allNodes) {
            const id = child.metadata?.groupId;
            if (id !== undefined && selectedGroups.has(id) && !groupsWithMedia.has(id) && isMediaResourceNode(child, allNodes)) {
                groupsWithMedia.add(id);
            }
        }
    }
    const emptyTargets: ReadonlyCanvasNode[] = [];
    const mediaCandidates: ReadonlyCanvasNode[] = [];
    for (const node of selected) {
        const hasMedia = node.type === CanvasNodeType.Group
            ? node.metadata?.status !== "loading" && groupsWithMedia.has(node.id)
            : isMediaResourceNode(node, allNodes);
        if (hasMedia) mediaCandidates.push(node);
        else if (isGenerationCapableNode(node)) emptyTargets.push(node);
    }

    if (emptyTargets.length > 0 && mediaCandidates.length > 0) {
        return {
            mode: "link-existing",
            sources: mediaCandidates,
            targets: emptyTargets,
        };
    }

    if (mediaCandidates.length >= 2 && emptyTargets.length === 0) {
        const incomingCount = new Map<string, number>();
        for (const edge of connections) {
            incomingCount.set(edge.toNodeId, (incomingCount.get(edge.toNodeId) ?? 0) + 1);
        }
        // 已有入边或写有提示词草稿的节点（尤其视频节点）优先视为接收参考素材的生成目标
        const explicitTargets = mediaCandidates.filter(
            (n) =>
                isGenerationCapableNode(n) &&
                ((incomingCount.get(n.id) ?? 0) > 0 || Boolean(n.metadata?.composerContent?.trim())),
        );
        if (explicitTargets.length === 1 && mediaCandidates.length > 1) {
            const target = explicitTargets[0];
            const sources = mediaCandidates.filter((n) => n.id !== target.id);
            if (sources.length > 0) {
                return { mode: "link-existing", sources: sources, targets: [target] };
            }
        }
        const videoNodes = mediaCandidates.filter((n) => n.type === CanvasNodeType.Video);
        const nonVideoMedia = mediaCandidates.filter((n) => n.type !== CanvasNodeType.Video);
        if (videoNodes.length === 1 && nonVideoMedia.length >= 1 && isGenericNodeTitle(videoNodes[0].title)) {
            return { mode: "link-existing", sources: nonVideoMedia, targets: videoNodes };
        }
    }

    if (mediaCandidates.length >= 1 && emptyTargets.length === 0) {
        return { mode: "create-target", sources: mediaCandidates };
    }

    return { mode: "none" };
}

export function resolveMediaLinkingPlan(
    allNodes: readonly ReadonlyCanvasNode[],
    connections: readonly ReadonlyCanvasConnection[],
    selectedIds: ReadonlySet<string>,
): MediaLinkingPlan {
    const plan = classifyMediaLinking(allNodes, connections, selectedIds);
    return plan.mode === "none" ? plan : { ...plan, sources: sortCanvasMediaNodes(plan.sources) };
}

function inferNodeResourceKind(node: ReadonlyCanvasNode): MentionMediaKind | null {
    if (node.type === CanvasNodeType.Image) return "image";
    if (node.type === CanvasNodeType.Video) return "video";
    if (node.type === CanvasNodeType.Audio) return "audio";
    if (node.type === CanvasNodeType.Text) return "text";
    const res = readNodeResource(node, "render");
    return res?.kind ?? null;
}

function expandOrderedReferenceSlots(
    orderedSources: readonly ReadonlyCanvasNode[],
    allNodes: readonly ReadonlyCanvasNode[],
): Array<{ nodeId: string; kind: MentionMediaKind; label: string }> {
    const expanded: ReadonlyCanvasNode[] = [];
    const seen = new Set<string>();
    for (const src of orderedSources) {
        if (src.type === CanvasNodeType.Group) {
            const members = sortCanvasMediaNodes(
                allNodes.filter((child) => child.metadata?.groupId === src.id && isMediaResourceNode(child, allNodes)),
            );
            for (const member of members) {
                if (!seen.has(member.id)) {
                    seen.add(member.id);
                    expanded.push(member);
                }
            }
        } else if (!seen.has(src.id)) {
            seen.add(src.id);
            expanded.push(src);
        }
    }
    const counts: Record<MentionMediaKind, number> = { image: 0, video: 0, audio: 0, text: 0 };
    const refs: Array<{ nodeId: string; kind: MentionMediaKind; label: string }> = [];
    for (const node of expanded) {
        const kind = inferNodeResourceKind(node);
        if (!kind) continue;
        const label = mentionLabel(kind, ++counts[kind]);
        refs.push({ nodeId: node.id, kind, label });
    }
    return refs;
}

function buildPromptBindPatch(
    targetNode: ReadonlyCanvasNode,
    orderedSources: readonly ReadonlyCanvasNode[],
    allNodes: readonly ReadonlyCanvasNode[],
): CanvasDocumentOp | null {
    const rawDraft = targetNode.metadata?.composerContent ?? targetNode.metadata?.prompt;
    if (!rawDraft) return null;
    const refs = expandOrderedReferenceSlots(orderedSources, allNodes);
    if (!refs.length) return null;
    const bound = bindMentions(rawDraft, refs);
    if (bound === targetNode.metadata?.composerContent) return null;
    if (targetNode.metadata?.composerContent === undefined && bound === rawDraft) return null;
    return {
        type: "update_node",
        id: targetNode.id,
        metadata: { composerContent: bound },
    };
}

function createsCycle(
    fromId: string,
    toId: string,
    connections: readonly ReadonlyCanvasConnection[],
): boolean {
    if (fromId === toId) return true;
    // 检查是否存在从 toId 出发到达 fromId 的有向路径
    const visited = new Set<string>([toId]);
    const queue = [toId];
    while (queue.length) {
        const current = queue.shift()!;
        for (const edge of connections) {
            if (edge.fromNodeId !== current) continue;
            if (edge.toNodeId === fromId) return true;
            if (!visited.has(edge.toNodeId)) {
                visited.add(edge.toNodeId);
                queue.push(edge.toNodeId);
            }
        }
    }
    return false;
}

export function buildLinkSortedMediaOps(
    graph: { nodes: readonly ReadonlyCanvasNode[]; connections: readonly ReadonlyCanvasConnection[] },
    params: {
        sourceNodeIds: readonly string[];
        targetNodeIds?: readonly string[];
        createTargetType?: CanvasNodeType.Video | CanvasNodeType.Image;
        targetPosition?: Position;
    },
): { ops: CanvasDocumentOp[]; targetNodeIds: string[]; linkedSourceIds: string[] } {
    const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
    const rawSources = params.sourceNodeIds
        .map((id) => nodeById.get(id))
        .filter((n): n is ReadonlyCanvasNode => Boolean(n && isMediaResourceNode(n, graph.nodes)));
    const sortedNewSources = sortCanvasMediaNodes(rawSources);
    if (!sortedNewSources.length) return { ops: [], targetNodeIds: [], linkedSourceIds: [] };

    const ops: CanvasDocumentOp[] = [];
    let targets: ReadonlyCanvasNode[] = [];
    let createdTarget: CanvasNodeData | null = null;

    if (params.createTargetType) {
        const bounds = nodeBounds(sortedNewSources as unknown as CanvasNodeData[]);
        const spec = getNodeSpec(params.createTargetType);
        const centerPosition = params.targetPosition ?? {
            x: bounds.right + 120 + spec.width / 2,
            y: (bounds.top + bounds.bottom) / 2,
        };
        createdTarget = createCanvasNode(params.createTargetType, centerPosition);
        ops.push({ type: "add_node", node: createdTarget });
        targets = [createdTarget];
    } else {
        targets = (params.targetNodeIds ?? [])
            .map((id) => nodeById.get(id))
            .filter((n): n is ReadonlyCanvasNode => Boolean(n && isGenerationCapableNode(n)));
    }

    if (!targets.length) return { ops: [], targetNodeIds: [], linkedSourceIds: [] };

    const allLinkedSourceIds = new Set<string>();

    for (const target of targets) {
        const existingIncoming = graph.connections.filter((c) => c.toNodeId === target.id);
        const existingUpstreamNodes = existingIncoming
            .map((c) => nodeById.get(c.fromNodeId))
            .filter((n): n is ReadonlyCanvasNode => Boolean(n));

        const combinedById = new Map<string, ReadonlyCanvasNode>();
        for (const up of existingUpstreamNodes) combinedById.set(up.id, up);
        for (const src of sortedNewSources) {
            if (src.id === target.id) continue;
            if (!createdTarget && createsCycle(src.id, target.id, graph.connections)) continue;
            combinedById.set(src.id, src);
            allLinkedSourceIds.add(src.id);
        }

        const orderedUpstream = sortCanvasMediaNodes([...combinedById.values()]);
        if (!orderedUpstream.length) continue;

        const sameOrder =
            existingIncoming.length === orderedUpstream.length &&
            existingIncoming.every((edge, idx) => edge.fromNodeId === orderedUpstream[idx].id);

        if (!sameOrder) {
            if (existingIncoming.length > 0) {
                ops.push({ type: "delete_connections", ids: existingIncoming.map((c) => c.id) });
            }
            for (const src of orderedUpstream) {
                ops.push({
                    type: "connect_nodes",
                    connection: { id: nanoid(), fromNodeId: src.id, toNodeId: target.id },
                });
            }
        }

        const promptPatch = buildPromptBindPatch(target, orderedUpstream, graph.nodes);
        if (promptPatch) ops.push(promptPatch);
    }

    return {
        ops,
        targetNodeIds: targets.map((t) => t.id),
        linkedSourceIds: [...allLinkedSourceIds],
    };
}

export function buildReorderNodeReferencesOps(
    graph: { nodes: readonly ReadonlyCanvasNode[]; connections: readonly ReadonlyCanvasConnection[] },
    targetNodeId: string,
): { ops: CanvasDocumentOp[]; changed: boolean; boundPrompt?: string } {
    const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
    const target = nodeById.get(targetNodeId);
    if (!target) return { ops: [], changed: false };

    const incoming = graph.connections.filter((c) => c.toNodeId === targetNodeId);
    if (!incoming.length) return { ops: [], changed: false };

    const upstreamNodes = incoming
        .map((c) => nodeById.get(c.fromNodeId))
        .filter((n): n is ReadonlyCanvasNode => Boolean(n));
    const sortedUpstream = sortCanvasMediaNodes(upstreamNodes);

    const ops: CanvasDocumentOp[] = [];
    const orderChanged =
        incoming.length !== sortedUpstream.length ||
        incoming.some((edge, idx) => edge.fromNodeId !== sortedUpstream[idx]?.id);

    if (orderChanged && sortedUpstream.length >= 2) {
        ops.push({ type: "delete_connections", ids: incoming.map((c) => c.id) });
        for (const src of sortedUpstream) {
            ops.push({
                type: "connect_nodes",
                connection: { id: nanoid(), fromNodeId: src.id, toNodeId: targetNodeId },
            });
        }
    }

    const promptPatch = buildPromptBindPatch(target, sortedUpstream, graph.nodes);
    let boundPrompt: string | undefined;
    if (promptPatch && promptPatch.type === "update_node") {
        ops.push(promptPatch);
        boundPrompt = promptPatch.metadata?.composerContent;
    }

    return { ops, changed: ops.length > 0, boundPrompt };
}
