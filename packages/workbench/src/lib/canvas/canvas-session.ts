import { protectLocked } from "@workbench/components/canvas/shots/production-lock";
import { uploadMediaFile, type UploadedFile } from "@workbench/services/file-storage";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { nanoid } from "nanoid";
import { z } from "zod";
import { applyOps, canvasDocumentOpSchema, type CanvasDocumentOp } from "@infinite-canvas/shared/canvas/ops/apply";
import { CanvasNodeType, type CanvasGraph, type CanvasNodeMetadata } from "@infinite-canvas/shared/canvas/schema/canvas";
import { PluginError } from "@infinite-canvas/shared/plugins";
import { positionedSnapshot, readonlySnapshot, translatedSnapshot } from "@infinite-canvas/plugin-sdk/readonly-snapshot";
import type { CanvasChangeSource, CanvasSelection, CanvasSnapshot, CanvasViewport, CanvasSessionEvents, CanvasTransactionOptions, CanvasSession as PublicCanvasSession } from "@infinite-canvas/plugin-sdk";
import type { CanvasProject, CanvasSaveReceipt, CanvasStore } from "@workbench/stores/canvas/use-canvas-store";

export type CanvasSessionSnapshot = CanvasGraph & { projectId: string; revision: number; selection: { nodeIds: string[]; connectionId: string | null }; viewport: CanvasViewport; canUndo: boolean; canRedo: boolean };
export type DragOrigin = { x: number; y: number; width?: number; height?: number };

// A completed model task may resize a card in the middle of a pointer gesture.
// Position follows its original center and the current pointer, never a stale corner.
export function draggedPosition(from: DragOrigin, node: { width: number; height: number }, dx: number, dy: number) {
    return {
        x: from.x + dx + ((from.width ?? node.width) - node.width) / 2,
        y: from.y + dy + ((from.height ?? node.height) - node.height) / 2,
    };
}

type Translation = {
    base: CanvasSessionSnapshot;
    dx: number;
    dy: number;
    moves?: (id: string) => boolean;
    read: () => CanvasSessionSnapshot;
};
type History = { past: CanvasGraph[]; future: CanvasGraph[] };
type TransactionOptions = CanvasTransactionOptions & { source: CanvasChangeSource };
type SessionOptions = { project: Pick<CanvasProject, "id" | "nodes" | "connections" | "viewport">; store: Pick<CanvasStore, "openProject" | "updateProject" | "flush" | "subscribeSaves">; signal?: AbortSignal };
const selectionSchema = z.object({ nodeIds: z.array(z.string()), connectionId: z.string().nullable() }).strict();
const viewportSchema = z.object({ x: z.number().finite(), y: z.number().finite(), k: z.number().finite().positive() }).strict();

export function sanitizeViewport(input?: Partial<CanvasViewport> | null, fallback: CanvasViewport = { x: 0, y: 0, k: 1 }): CanvasViewport {
    const k = typeof input?.k === "number" && Number.isFinite(input.k) && input.k > 0 ? Math.min(Math.max(input.k, 0.05), 5) : fallback.k;
    const x = typeof input?.x === "number" && Number.isFinite(input.x) ? input.x : fallback.x;
    const y = typeof input?.y === "number" && Number.isFinite(input.y) ? input.y : fallback.y;
    return { x, y, k };
}

function isInFlightGenerationMetadata(metadata?: CanvasNodeMetadata): boolean {
    return Boolean(metadata && (metadata.status === "loading" || metadata.webVideoTask || metadata.webVideoSubmissionId || metadata.tasks?.length));
}

function sameInFlightGenerationRun(a?: CanvasNodeMetadata, b?: CanvasNodeMetadata): boolean {
    if (!a || !b || !isInFlightGenerationMetadata(a) || !isInFlightGenerationMetadata(b)) return false;
    if (a.generationSubmittedAt !== b.generationSubmittedAt) return false;
    if (a.webVideoSubmissionId !== b.webVideoSubmissionId) return false;
    if ((a.webVideoTask?.id ?? "") !== (b.webVideoTask?.id ?? "") || (a.webVideoTask?.runId ?? "") !== (b.webVideoTask?.runId ?? "")) return false;
    const aTasks = a.tasks?.map((t) => t.taskId).join(",") ?? "";
    const bTasks = b.tasks?.map((t) => t.taskId).join(",") ?? "";
    return aTasks === bTasks;
}

/** 网页的实时图权威；存储只接收已提交快照，预览与图历史分开。 */
export class CanvasSession implements PublicCanvasSession {
    readonly projectId: string;
    readonly signal: AbortSignal;
    private id = nanoid();
    private controller = new AbortController();
    private document: CanvasGraph;
    private snapshot: CanvasSessionSnapshot;
    // A result is not a user edit. Follow only the exact immutable metadata
    // shared with a pending snapshot, never a reused node id or an earlier run.
    private generationResults = new WeakMap<object, { latest: CanvasGraph["nodes"][number] }>();
    private history = readonlySnapshot<History>({ past: [], future: [] }) as History;
    private listeners = new Set<() => void>();
    private events = new Map<keyof CanvasSessionEvents, Set<(payload: never) => void | Promise<void>>>();
    private notifications: (() => void)[] = [];
    private notifying = false;
    private preview?: { graph: CanvasGraph };
    private translation?: Translation;
    private viewportTimer?: ReturnType<typeof setTimeout>;
    private savedRevision = 0;
    private unsubscribeSaves: () => void;
    private closing?: Promise<void>;
    private removeAbort?: () => void;

    constructor(private options: SessionOptions) {
        this.projectId = options.project.id;
        this.signal = this.controller.signal;
        this.document = readonlySnapshot(applyOps<CanvasGraph>({ nodes: [], connections: [] }, [{ type: "replace_graph", graph: { nodes: options.project.nodes, connections: options.project.connections } }])) as CanvasGraph;
        this.snapshot = readonlySnapshot<CanvasSessionSnapshot>({ ...this.document, projectId: this.projectId, revision: 0, selection: { nodeIds: [], connectionId: null }, viewport: sanitizeViewport(options.project.viewport), canUndo: false, canRedo: false }) as CanvasSessionSnapshot;
        this.unsubscribeSaves = options.store.subscribeSaves((receipt) => this.saved(receipt));
        if (options.signal) {
            const close = () => { void this.close().catch((error) => console.error("画布退出保存失败", error)); };
            options.signal.addEventListener("abort", close, { once: true });
            this.removeAbort = () => options.signal!.removeEventListener("abort", close);
            if (options.signal.aborted) close();
        }
    }

    private assertActive() {
        if (this.signal.aborted || !this.options.store.openProject(this.projectId)) throw new PluginError("PLUGIN_PROJECT_CHANGED");
    }

    getSnapshot = () => {
        this.assertActive();
        return this.translation?.read() ?? this.snapshot;
    };

    // The renderer can query the unchanged scene in translated coordinates.
    // Consumers that need actual node positions still get the frozen graph.
    getRenderFrame = () => {
        this.assertActive();
        return this.translation ?? this.snapshot;
    };

    getMetadataNodes = () => {
        this.assertActive();
        return this.snapshot.nodes;
    };

    private resolveTranslation() {
        if (!this.translation || !this.preview) return;
        const snapshot = this.translation.read();
        this.preview.graph = readonlySnapshot({ nodes: snapshot.nodes, connections: snapshot.connections }) as CanvasGraph;
        this.snapshot = snapshot;
        this.translation = undefined;
    }

    // A pointer preview changes visible coordinates without advancing the saved revision.
    hasActivePreview() { return this.preview !== undefined; }

    async commitMediaResult(source: { input: Blob | string } | { external: UploadedFile }, signal: AbortSignal, apply: (file: UploadedFile) => boolean, options?: { onAccepted?: () => void }) {
        const file = "external" in source ? source.external : await uploadMediaFile(source.input, "file", signal);
        signal.throwIfAborted();
        const revision = this.snapshot.revision;
        // 结果已入图后，发布通知抛错也算受理。
        try { if (!apply(file)) throw new ModelExecutionError("MODEL_TASK_CONFLICT"); }
        finally { if (this.snapshot.revision !== revision) options?.onAccepted?.(); }
    }

    subscribe = (listener: () => void) => {
        this.assertActive();
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    };

    on<K extends keyof CanvasSessionEvents>(event: K, handler: (payload: CanvasSessionEvents[K]) => void | Promise<void>) {
        this.assertActive();
        const listeners = this.events.get(event) ?? new Set();
        listeners.add(handler as (payload: never) => void | Promise<void>);
        this.events.set(event, listeners);
        return () => { listeners.delete(handler as (payload: never) => void | Promise<void>); };
    }

    private emit<K extends keyof CanvasSessionEvents>(event: K, payload: CanvasSessionEvents[K]) {
        const snapshot = readonlySnapshot(payload);
        for (const listener of this.events.get(event) ?? []) {
            if (this.signal.aborted) break;
            try { void Promise.resolve(listener(snapshot as never)).catch((error) => console.error("画布事件处理失败", error)); }
            catch (error) { console.error("画布事件处理失败", error); }
        }
    }

    private publish() {
        for (const listener of this.listeners) {
            if (this.signal.aborted) break;
            try { listener(); }
            catch (error) { console.error("画布订阅处理失败", error); }
        }
    }

    private announce(notification: () => void) {
        this.notifications.push(notification);
        if (this.notifying) return;
        this.notifying = true;
        try { while (this.notifications.length && !this.signal.aborted) this.notifications.shift()!(); }
        finally { this.notifying = false; }
    }

    private selected(graph: CanvasGraph, selection?: CanvasSelection) {
        // A pure viewport update preserves the validated selection. During a preview
        // the visible graph can be different from the committed document.
        if (!selection && graph.connections === this.snapshot.connections &&
            (graph.nodes === this.snapshot.nodes || (graph.nodes.length === this.snapshot.nodes.length &&
                graph.nodes.every((node, i) => node.id === this.snapshot.nodes[i].id))))
            return this.snapshot.selection;
        const requested = selection ? selectionSchema.parse(selection) : this.snapshot.selection;
        if (!requested.nodeIds.length && requested.connectionId === null)
            return !this.snapshot.selection.nodeIds.length && this.snapshot.selection.connectionId === null ? this.snapshot.selection : requested;
        const nodes = new Set(graph.nodes.map((node) => node.id));
        const connection = requested.connectionId === null || graph.connections.some((edge) => edge.id === requested.connectionId);
        if (selection && (requested.nodeIds.some((id) => !nodes.has(id)) || !connection)) throw new Error("NODE_NOT_FOUND");
        const nodeIds = [...new Set(requested.nodeIds)].filter((id) => nodes.has(id));
        const connectionId = connection ? requested.connectionId : null;
        return nodeIds.length === this.snapshot.selection.nodeIds.length && nodeIds.every((id, index) => id === this.snapshot.selection.nodeIds[index]) && connectionId === this.snapshot.selection.connectionId ? this.snapshot.selection : { nodeIds, connectionId };
    }

    private commit(graph: CanvasGraph, options: TransactionOptions, history = true, removedNodeIds?: readonly string[]) {
        this.assertActive();
        this.resolveTranslation();
        const before = this.snapshot;
        const changed = graph.nodes !== this.document.nodes || graph.connections !== this.document.connections;
        if (changed) protectLocked(this, this.document, graph, !history && options.source.kind === "system" ? options.source.id : undefined);
        const visualGraph = !changed && this.preview ? this.preview.graph : graph;
        const selection = this.selected(visualGraph, options.selection);
        const candidateViewport = options.viewport ? viewportSchema.parse(options.viewport) : before.viewport;
        const viewport = candidateViewport.x === before.viewport.x && candidateViewport.y === before.viewport.y && candidateViewport.k === before.viewport.k ? before.viewport : candidateViewport;
        if (!changed && selection === before.selection && viewport === before.viewport) return before;
        const source = readonlySnapshot({ ...options.source });
        const generation = !history && source.kind === "system" && (source.id === "generation" || source.id === "web-video-task" || source.id === "model-task");
        const nextHistory = changed ? { past: history ? [...this.history.past.slice(-49), this.document] : this.history.past, future: generation ? this.history.future : [] } : this.history;
        const document = readonlySnapshot(graph) as CanvasGraph;
        // A coordinate-only transaction keeps every generation metadata reference.
        // Do not rebuild the ID map unless a result could need rebinding.
        const movedOnly = changed && !generation && document.nodes.length === this.document.nodes.length &&
            document.nodes.every((node, i) => {
                const old = this.document.nodes[i];
                return old.id === node.id && old.type === node.type && old.metadata === node.metadata;
            });
        const previousById = changed && !movedOnly ? new Map(this.document.nodes.map(node => [node.id, node])) : undefined;
        if (changed && previousById) {
            for (const node of document.nodes) {
                const old = previousById.get(node.id);
                const metadata = old?.metadata;
                if (!old || old.type !== node.type || !metadata || !node.metadata || metadata === node.metadata) continue;
                if (generation) {
                    if (!isInFlightGenerationMetadata(metadata)) continue;
                    const record = this.generationResults.get(metadata) ?? { latest: old };
                    record.latest = node;
                    this.generationResults.set(metadata, record);
                    this.generationResults.set(node.metadata, record);
                } else if (sameInFlightGenerationRun(metadata, node.metadata)) {
                    // Preserve result linkage when the user moves/groups/edits a node while its generation is still running.
                    const record = this.generationResults.get(metadata) ?? { latest: node };
                    this.generationResults.set(metadata, record);
                    this.generationResults.set(node.metadata, record);
                }
            }
        }
        if (changed && this.preview) {
            if (graph === this.preview.graph) {
                // The gesture is committing its own validated preview.
                this.preview = undefined;
            } else if (generation && previousById) {
                // 后台生成回显到达时，若用户正在拖拽/缩放其他节点（preview 激活），将新结果无损合并进 preview.graph，
                // 既不打断用户正在进行的拖拽手势，也绝不允许拖拽结束提交旧 preview 时覆盖刚回显的 src/storageKey！
                const nextById = new Map(document.nodes.map(node => [node.id, node]));
                const rebasedNodes = this.preview.graph.nodes.map(previewNode => {
                    const oldNode = previousById.get(previewNode.id);
                    const nextNode = nextById.get(previewNode.id);
                    if (!oldNode || !nextNode || oldNode === nextNode) return previewNode;
                    const userMovedOrResized =
                        previewNode.position.x !== oldNode.position.x ||
                        previewNode.position.y !== oldNode.position.y ||
                        previewNode.width !== oldNode.width ||
                        previewNode.height !== oldNode.height;
                    if (!userMovedOrResized) return nextNode;
                    const userResized = previewNode.width !== oldNode.width || previewNode.height !== oldNode.height;
                    if (userResized) return { ...previewNode, metadata: nextNode.metadata };
                    const centerX = previewNode.position.x + previewNode.width / 2;
                    const centerY = previewNode.position.y + previewNode.height / 2;
                    return {
                        ...nextNode,
                        position: { x: centerX - nextNode.width / 2, y: centerY - nextNode.height / 2 },
                    };
                });
                this.preview.graph = readonlySnapshot({ nodes: rebasedNodes, connections: this.preview.graph.connections }) as CanvasGraph;
            } else {
                this.preview = undefined;
            }
        }
        const effectiveVisualGraph = this.preview ? this.preview.graph : document;
        const effectiveSelection = changed && this.preview ? this.selected(effectiveVisualGraph, options.selection) : selection;
        const snapshot = readonlySnapshot({ ...effectiveVisualGraph, projectId: this.projectId, revision: before.revision + Number(changed), selection: effectiveSelection, viewport, canUndo: nextHistory.past.length > 0, canRedo: nextHistory.future.length > 0 }) as CanvasSessionSnapshot;
        this.document = document;
        this.history = readonlySnapshot(nextHistory) as History;
        this.snapshot = snapshot;
        if (changed) this.options.store.updateProject(this.projectId, document, { sessionId: this.id, revision: snapshot.revision, source });
        if (viewport !== before.viewport) this.scheduleViewport();
        this.announce(() => {
            this.publish();
            if (changed) this.emit("document.committed", { projectId: this.projectId, revision: snapshot.revision, source, operation: "transact", ...(removedNodeIds && { removedNodeIds }) });
            if (selection !== before.selection) this.emit("selection.changed", { projectId: this.projectId, selection: snapshot.selection, source });
            if (viewport !== before.viewport) this.emit("viewport.changed", { projectId: this.projectId, viewport: snapshot.viewport, source });
        });
        return snapshot;
    }

    private prepare(ops: CanvasDocumentOp[]) {
        this.assertActive();
        const operations = z.array(canvasDocumentOpSchema).parse(ops);
        const graph = applyOps(this.document, operations);
        const removed = new Set<string>();
        for (const op of operations) {
            if (op.type === "delete_node") {
                for (const id of op.ids) removed.add(id);
            } else if (op.type === "replace_graph") {
                const nextIds = new Set(op.graph.nodes.map((node) => node.id));
                for (const node of this.document.nodes) if (!nextIds.has(node.id)) removed.add(node.id);
            }
        }
        return { graph, removed: removed.size ? [...removed] : undefined };
    }

    /** 宿主手势和已自行接收素材的内置命令同步提交。 */
    transact(ops: CanvasDocumentOp[], options: TransactionOptions) {
        const { graph, removed } = this.prepare(ops);
        return this.commit(graph, options, true, removed);
    }

    async transactWithMedia(ops: CanvasDocumentOp[], options: TransactionOptions, assertCurrent: () => void) {
        assertCurrent();
        const { graph, removed } = this.prepare(ops);
        return this.commit(graph, options, true, removed);
    }

    /** 宿主媒体结果、排序等完整更新仍经过同一纯文档操作。 */
    updateDocument(updater: (graph: CanvasGraph) => CanvasGraph, options: TransactionOptions & { history?: boolean }) {
        this.assertActive();
        const graph = applyOps(this.document, [{ type: "replace_graph", graph: updater(this.document) }]);
        return this.commit(graph, options, options.history !== false);
    }

    /** 仅宿主手势可持有；被其他事务替换后不能提交旧草稿。 */
    beginPreview() {
        this.assertActive();
        if (this.preview) throw new PluginError("PLUGIN_OPERATION_FAILED");
        const preview = { graph: this.document };
        const initial = this.document;
        let limits: { left: number; right: number; top: number; bottom: number } | undefined;
        this.preview = preview;
        const active = () => { this.assertActive(); if (this.preview !== preview) throw new PluginError("PLUGIN_INACTIVE"); };
        const publish = (graph: CanvasGraph) => {
            this.translation = undefined;
            preview.graph = readonlySnapshot(graph) as CanvasGraph;
            this.snapshot = readonlySnapshot({ ...this.snapshot, ...preview.graph }) as CanvasSessionSnapshot;
            this.announce(() => this.publish());
            return preview.graph;
        };
        // Only the gesture owns this immutable set. A retained frame must
        // continue to resolve the same nodes after later moves and cancellation.
        let moves: ((id: string) => boolean) | undefined;
        let activeIds: ReadonlySet<string> | undefined;
        const translate = (dx: number, dy: number, ids?: ReadonlySet<string>) => {
            active();
            if (preview.graph !== initial || (limits && ids !== activeIds)) return false;
            if (!limits) {
                activeIds = ids;
                const selected = ids && new Set(ids);
                moves = selected ? (id) => selected.has(id) : undefined;
                limits = { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity };
                for (const { id, position: { x, y } } of initial.nodes) {
                    if (moves && !moves(id)) continue;
                    limits.left = Math.min(limits.left, x);
                    limits.right = Math.max(limits.right, x);
                    limits.top = Math.min(limits.top, y);
                    limits.bottom = Math.max(limits.bottom, y);
                }
            }
            if (![limits.left + dx, limits.right + dx, limits.top + dy, limits.bottom + dy].every(Number.isFinite))
                throw new Error("INVALID_POSITION");
            const base = this.snapshot;
            const selected = moves;
            // Even a partial selection must stay lazy when a plugin only
            // reads scale, selection or revision. The private ID set is immutable.
            const translated = translatedSnapshot(base, dx, dy, selected);
            const read = () => translated;
            this.translation = Object.freeze({ base, dx, dy, moves: selected, read });
            this.announce(() => this.publish());
            return true;
        };
        return {
            translateAll: (dx: number, dy: number) => translate(dx, dy),
            translateSelection: (ids: ReadonlySet<string>, dx: number, dy: number) => translate(dx, dy, ids),
            // This path only moves existing nodes. Metadata may have changed since
            // pointerdown, so reuse the latest preview node rather than an old snapshot.
            move: (positions: ReadonlyMap<string, DragOrigin>, dx: number, dy: number) => {
                active();
                const nodes = preview.graph.nodes.map(node => {
                    const from = positions.get(node.id);
                    if (!from) return node;
                    const { x, y } = draggedPosition(from, node, dx, dy);
                    return positionedSnapshot(node, x, y);
                });
                return publish({ ...preview.graph, nodes });
            },
            update: (updater: (graph: CanvasGraph) => CanvasGraph) => {
                active();
                this.resolveTranslation();
                publish(applyOps(preview.graph, [{ type: "replace_graph", graph: updater(preview.graph) }]));
            },
            commit: (source: CanvasChangeSource) => { active(); this.resolveTranslation(); const result = this.commit(preview.graph, { source }); this.preview = undefined; return result; },
            cancel: () => {
                active();
                this.translation = undefined;
                this.preview = undefined;
                this.snapshot = readonlySnapshot({ ...this.snapshot, ...this.document }) as CanvasSessionSnapshot;
                this.announce(() => this.publish());
            },
        };
    }

    getHistory() { return this.history; }

    private restore(direction: "past" | "future", source: CanvasChangeSource) {
        this.assertActive();
        const historyGraph = this.history[direction].at(-1);
        if (!historyGraph) return this.getSnapshot();
        const validGroupIds = new Set(historyGraph.nodes.filter(node => node.type === CanvasNodeType.Group).map(node => node.id));
        const nodes = historyGraph.nodes.map(node => {
            const latest = node.metadata && this.generationResults.get(node.metadata)?.latest;
            if (!latest || latest.id !== node.id || latest.type !== node.type || latest.metadata === node.metadata) return node;
            // Keep layout and valid group membership from this history step so undoing group/ungroup never creates dangling groupIds.
            const historicalGroupId = node.metadata?.groupId && validGroupIds.has(node.metadata.groupId) ? node.metadata.groupId : undefined;
            const mergedMetadata = latest.metadata && latest.metadata.groupId !== historicalGroupId
                ? { ...latest.metadata, groupId: historicalGroupId }
                : latest.metadata;
            return { ...node, metadata: mergedMetadata };
        });
        const target = readonlySnapshot({ ...historyGraph, nodes }) as CanvasGraph;
        protectLocked(this, this.document, target, undefined, source.kind === "ui");
        const next = direction === "past" ? { past: this.history.past.slice(0, -1), future: [...this.history.future, this.document] } : { past: [...this.history.past.slice(-49), this.document], future: this.history.future.slice(0, -1) };
        this.history = next;
        this.resolveTranslation();
        const before = this.snapshot;
        this.translation = undefined;
        this.preview = undefined;
        this.document = target;
        this.history = readonlySnapshot(next) as History;
        this.snapshot = readonlySnapshot<CanvasSessionSnapshot>({ ...before, ...target, revision: before.revision + 1, selection: { nodeIds: [], connectionId: null }, canUndo: next.past.length > 0, canRedo: next.future.length > 0 }) as CanvasSessionSnapshot;
        const snapshot = this.snapshot;
        const origin = readonlySnapshot({ ...source });
        this.options.store.updateProject(this.projectId, target, { sessionId: this.id, revision: this.snapshot.revision, source: origin });
        this.announce(() => {
            this.publish();
            this.emit("document.committed", { projectId: this.projectId, revision: snapshot.revision, source: origin, operation: direction === "past" ? "undo" : "redo" });
            if (before.selection.nodeIds.length || before.selection.connectionId !== null) this.emit("selection.changed", { projectId: this.projectId, selection: snapshot.selection, source: origin });
        });
        return snapshot;
    }

    undo(source: CanvasChangeSource) { return this.restore("past", source); }
    redo(source: CanvasChangeSource) { return this.restore("future", source); }
    setSelection(selection: CanvasSelection, source: CanvasChangeSource) { this.commit(this.document, { source, selection }); }
    setViewport(viewport: CanvasViewport, source: CanvasChangeSource) { this.commit(this.document, { source, viewport }); }

    private scheduleViewport() {
        clearTimeout(this.viewportTimer);
        this.viewportTimer = setTimeout(() => { this.persistViewport(); }, 500);
        (this.viewportTimer as unknown as { unref?: () => void }).unref?.();
    }

    private persistViewport() {
        if (this.viewportTimer === undefined) return;
        clearTimeout(this.viewportTimer);
        this.viewportTimer = undefined;
        this.options.store.updateProject(this.projectId, { viewport: this.snapshot.viewport });
    }

    private saved(receipt: CanvasSaveReceipt) {
        if (receipt.projectId !== this.projectId) return;
        if (this.signal.aborted) return;
        if (receipt.commit?.sessionId !== this.id) return;
        const { revision, source } = receipt.commit;
        if (receipt.status === "failed") this.announce(() => this.emit("document.saveFailed", { projectId: this.projectId, revision, source, code: receipt.code }));
        else if (revision > this.savedRevision) {
            this.savedRevision = revision;
            this.announce(() => this.emit("document.saved", { projectId: this.projectId, revision, source }));
        }
    }

    async flush() {
        this.assertActive();
        this.persistViewport();
        await this.options.store.flush(this.projectId);
        this.assertActive();
    }

    close() {
        if (this.closing) return this.closing;
        this.persistViewport();
        this.controller.abort(new PluginError("PLUGIN_PROJECT_CHANGED"));
        this.translation = undefined;
        this.preview = undefined;
        this.removeAbort?.();
        this.listeners.clear();
        this.events.clear();
        this.notifications = [];
        return this.closing = this.options.store.flush(this.projectId).then(() => { this.unsubscribeSaves(); }).catch((error) => { this.closing = undefined; throw error; });
    }
}
