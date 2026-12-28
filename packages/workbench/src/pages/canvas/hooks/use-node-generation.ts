import { planSpec, preparePayment, spendReserved } from "@workbench/lib/canvas/generation-reservation";
import { checkGenerationBalance } from "@workbench/lib/canvas/generation-balance";
import { assertUnlocked } from "@workbench/components/canvas/shots/production-lock";
import { assertCanSubmit, checkProduction, exclusiveGeneration } from "@workbench/components/canvas/shots/production-generation";
import { useProductionDialog } from "@workbench/components/canvas/shots/production-dialog";
import { computeMediaSize, inferMediaScale } from "@workbench/lib/media-size";
import { commitHostTransaction } from "@workbench/lib/canvas/host-transaction";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { toast } from "sonner";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { nanoid } from "nanoid";
import type { CommandContext, PluginCommand } from "@infinite-canvas/plugin-sdk";
import { bindHostActions } from "@workbench/lib/canvas/host-actions";
import { commands, nodeGenerate, nodeRetry, nodeStop, nodeOpenPanel, nodeSetTextContent } from "@infinite-canvas/plugin-sdk/builtin";
import { PluginError, getPluginErrorMessage } from "@infinite-canvas/shared/plugins";
import { ModelExecutionError, videoDownloadPending, videoStorageFull } from "@infinite-canvas/shared/model-http";
import { CanvasNodeType, isCanvasTaskBinding, isWebVideoTaskOwner, type CanvasNodeData, type CanvasNodeMetadata, type CanvasNodeImage, type CanvasNodeText, type CanvasWebVideoTask } from "@infinite-canvas/shared/canvas/schema/canvas";
import { NODE_DEFAULT_SIZE } from "@infinite-canvas/shared/canvas/schema/node-specs";
import type { CanvasDocumentOp } from "@infinite-canvas/shared/canvas/ops/apply";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { prepareImage } from "@workbench/lib/canvas/canvas-session-media";
import { builtinPlugin, workspaceBinding } from "@workbench/lib/plugins/registry";
import { emitPluginEvent } from "@workbench/lib/plugins/runtime";
import { notifyRuntimeWake, subscribeRuntimeWake } from "@workbench/lib/local-socket";
import { bindMentions, hasExplicitImageMention } from "@workbench/lib/canvas/linked-media";
import { buildNodeMentionReferences } from "@workbench/lib/canvas/canvas-resource-references";
import { getNodeDefinition, getNodeSpec, readNodeResource } from "@workbench/lib/canvas/node-registry";
import { registerCanvasNodeAsset } from "@workbench/lib/canvas/register-canvas-asset";
import { reserveOrder, useVideoRecovery } from "./video-recovery";
import { useCanvasTasks } from "../use-canvas-tasks";
import { models } from "@workbench/services/api/models/runtime";
import { requestEdit, requestGeneration, requestImageQuestion } from "@workbench/services/api/image";
import { requestAudioGeneration } from "@workbench/services/api/audio";
import { createVideoGenerationTask, isVideoTaskFailed, resolveGeneratedVideo, videoChannelFingerprint, waitForVideoGenerationTask } from "@workbench/services/api/video";
import type { UploadedFile } from "@workbench/services/file-storage";
import { useConfigStore, useEffectiveConfig, type AiConfig } from "@workbench/stores/use-config-store";
import { useAssetStore } from "@workbench/stores/use-asset-store";
import { trackVideo } from "@workbench/stores/canvas/use-video-progress";
import { getDataUrlByteSize } from "@workbench/lib/image-utils";
import { fitNodeSize } from "@workbench/lib/canvas/canvas-node-size";
import { audioMetadata, buildAudioGenerationMetadata, buildImageGenerationMetadata, createCanvasNode, imageMetadata, videoMetadata } from "@workbench/lib/canvas/canvas-node-factory";
import { missingOrder, pendingVideoDownload, buildGenerationConfig, generationReferences, getGenerationCount, hasResumableVideoTask, isGenerationCanceled, resetInterruptedGeneration, resetWebVideoSubmission, resolveMetadataReferences, sourceNodeReferenceImages } from "@workbench/lib/canvas/canvas-generation-helpers";
import { videoRequestPlan } from "@workbench/services/api/video";
import { videoContext, buildNodeGenerationContext, buildNodeResponseMessages } from "@workbench/components/canvas/canvas-node-generation";
import type { CanvasNodeGenerationMode } from "@workbench/components/canvas/canvas-node-prompt-panel";
import type { ReferenceVideo, ReferenceAudio } from "@workbench/types/media";
import { resolveNodeRetryTarget, setTextNodeContent, startNodeGenerationRequest, stopNodeGenerationRequests, type CanvasGenerationRequest } from "@workbench/lib/canvas/node-generation-state";
import { confirmNodeStop, type NodeStopConfirmation } from "@workbench/lib/canvas/confirm-node-stop";
import { readWebVideoTaskResult, sameWebVideoTask, saveWebVideoTask } from "./web-video-task";
import { createImageEditCommands, type ApplyCanvasImageResult } from "./image-edit-generation";
import type { OpenNodePanel } from "./use-plugin-host";

const VIDEO_NODE_MAX_WIDTH = 420;
const VIDEO_NODE_MAX_HEIGHT = 420;
const NODE_STATUS_IDLE = "idle" as const;
const NODE_STATUS_LOADING = "loading" as const;
const NODE_STATUS_SUCCESS = "success" as const;
const NODE_STATUS_ERROR = "error" as const;

function sameActiveGenerationMetadata(was?: CanvasNodeMetadata, now?: CanvasNodeMetadata): boolean {
    if (was === now) return true;
    if (!was || !now) return false;
    const nowActive = now.status === NODE_STATUS_LOADING || Boolean(now.webVideoTask || now.webVideoSubmissionId || now.tasks?.length);
    if (!nowActive) return false;
    const hasRunIdentity = Boolean(
        was.generationSubmittedAt !== undefined ||
        was.webVideoSubmissionId !== undefined ||
        was.webVideoTask !== undefined ||
        was.tasks?.length,
    );
    if (!hasRunIdentity) return false;
    if (was.generationSubmittedAt !== now.generationSubmittedAt) return false;
    if (was.webVideoSubmissionId !== now.webVideoSubmissionId) return false;
    if ((was.webVideoTask?.id ?? "") !== (now.webVideoTask?.id ?? "") || (was.webVideoTask?.runId ?? "") !== (now.webVideoTask?.runId ?? "")) return false;
    const wasTasks = was.tasks?.map((item) => item.taskId).join(",") ?? "";
    const nowTasks = now.tasks?.map((item) => item.taskId).join(",") ?? "";
    return wasTasks === nowTasks;
}

function generationErrorMessage(error: unknown) {
    console.error("[canvas] node generation", error instanceof ModelExecutionError ? error.code : "PLUGIN_OPERATION_FAILED");
    return error instanceof ModelExecutionError ? error.message : getPluginErrorMessage(error);
}

function applyGeneratedVideo(item: CanvasNodeData, video: UploadedFile, extra: CanvasNodeData["metadata"] = {}): CanvasNodeData {
    const videoSize = fitNodeSize(video.width || item.width, video.height || item.height, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
    return {
        ...item,
        width: videoSize.width,
        height: videoSize.height,
        position: { x: item.position.x + item.width / 2 - videoSize.width / 2, y: item.position.y + item.height / 2 - videoSize.height / 2 },
        metadata: { ...item.metadata, ...videoMetadata(video), cgerRecoveryId: undefined, webVideoSubmissionId: undefined, webVideoTask: undefined, ...extra },
    };
}

type NodeGenerationOptions = {
    setDialogNodeId: Dispatch<SetStateAction<string | null>>;
    capturePanel: (nodeId: string) => OpenNodePanel | null;
    setReferencePickerNodeId: Dispatch<SetStateAction<string | null>>;
    setExpandedBatchNodeIds: Dispatch<SetStateAction<Set<string>>>;
};

export function useNodeGeneration(session: CanvasSession, { setDialogNodeId, capturePanel, setReferencePickerNodeId, setExpandedBatchNodeIds }: NodeGenerationOptions) {
    const [stopConfirmations, setStopConfirmations] = useState<(NodeStopConfirmation & { id: string; pending: boolean })[]>([]);
    const presentStop = useCallback((choice: NodeStopConfirmation) => {
        const id = nanoid();
        setStopConfirmations(current => [...current, {
            ...choice, id, pending: false,
            accept: () => {
                setStopConfirmations(items => items.map(item => item.id === id ? { ...item, pending: true } : item));
                return choice.accept();
            },
        }]);
        return () => setStopConfirmations(current => current.filter(item => item.id !== id));
    }, []);
    const effectiveConfig = useEffectiveConfig();
    const { ask, productionDialog } = useProductionDialog();
    const isAiConfigReady = useConfigStore((state) => state.isAiConfigReady);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const addAsset = useAssetStore((state) => state.addAsset);
    const projectId = session.projectId;
    const projectScope = useMemo(() => Object.freeze({ ...workspaceBinding, kind: "project" as const, projectId: session.projectId, signal: session.signal }), [session]);
    const nodesRef = useMemo(() => ({ get current() { return session.getSnapshot().nodes; } }), [session]);
    const connectionsRef = useMemo(() => ({ get current() { return session.getSnapshot().connections; } }), [session]);
    const [runningNodeId, setRunningNodeId] = useState<string | null>(null);
    const setGenerationNodes = useCallback((value: SetStateAction<CanvasNodeData[]>) => {
        session.updateDocument((document) => ({ ...document, nodes: typeof value === "function" ? value(document.nodes) : value }), { source: { kind: "system", id: "generation" }, history: false });
    }, [session]);
    const generationRequestsRef = useRef(new Map<string, CanvasGenerationRequest>());
    const webWatchdogBackoffRef = useRef(new Map<string, { lastAt: number; count: number }>());
    const cancelTask = useCallback((signal: AbortSignal) => {
        for (const request of generationRequestsRef.current.values()) if (request.controller.signal === signal) request.controller.abort();
    }, []);
    const task = useCanvasTasks(session, cancelTask);
    const applyResult = useCallback((nodeId: string, kind: "image" | "video" | "text" | "audio", signal: AbortSignal, update: (nodes: CanvasNodeData[]) => CanvasNodeData[], taskId?: string) => {
        signal.throwIfAborted();
        if (models.tasks && taskId && !task.canApply(taskId, nodeId, signal)) throw new ModelExecutionError("MODEL_TASK_CANCELLED");
        // 必须在 session.updateDocument 回调内部基于最新图快照（latestDoc）原子计算并合并，
        // 彻底杜绝边等生成边改其他节点、自动保存或并发多槽位出图时被闭包旧 nodes 快照覆盖！
        let appliedNode: CanvasNodeData | undefined;
        let changed = false;
        session.updateDocument((latestDoc) => {
            const target = latestDoc.nodes.find((node) => node.id === nodeId);
            if (!target) return latestDoc;
            const nextNodes = update(latestDoc.nodes);
            const updated = nextNodes.find((node) => node.id === nodeId);
            if (!updated || updated === target) return latestDoc;
            changed = true;
            appliedNode = updated;
            return { nodes: nextNodes, connections: latestDoc.connections };
        }, { source: { kind: "system", id: "generation" }, history: false });
        if (!changed) return false;
        if (models.tasks && taskId) task.applied(taskId, signal);
        emitPluginEvent("result.applied", { projectId: session.projectId, kind, nodeIds: [nodeId], ...(taskId ? { taskId } : {}) });
        if (appliedNode) registerCanvasNodeAsset(appliedNode, "生成");
        return true;
    }, [session, task.canApply, task.applied]);

    const applyImageResult = useCallback<ApplyCanvasImageResult>(async ({ nodeId, signal, taskId }, url, update, onAccepted) => {
        if (taskId && !task.canApply(taskId, nodeId, signal)) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
        const image = await prepareImage(url, signal);
        signal.throwIfAborted();
        const revision = session.getSnapshot().revision;
        try {
            const applied = applyResult(nodeId, "image", signal, (nodes) => update(nodes, image), taskId);
            if (!applied && taskId) task.applied(taskId, signal);
            return applied;
        } finally {
            // 结果已入图后，发布通知抛错也算受理。
            if (session.getSnapshot().revision !== revision) onAccepted();
        }
    }, [applyResult, session, task.applied, task.canApply]);

    useEffect(() => () => {
        generationRequestsRef.current.forEach(({ controller, release }) => { release(); controller.abort(); });
        generationRequestsRef.current.clear();
    }, [projectId]);
    useEffect(() => session.subscribe(() => {
        if (!generationRequestsRef.current.size) return;
        const nodes = new Map(session.getMetadataNodes().map((node) => [node.id, node]));
        for (const request of generationRequestsRef.current.values()) {
            const node = nodes.get(request.targetNodeId);
            const target = request.mediaTarget;
            if (!node || target && (node.type !== target.type || target.originType !== undefined && nodes.get(request.originNodeId)?.type !== target.originType || target.slotId !== undefined && !node.metadata?.images?.some((image) => image.id === target.slotId)) ||
                request.webVideoSubmissionId && !request.webVideoTask && (node.type !== CanvasNodeType.Video || node.metadata?.webVideoSubmissionId !== request.webVideoSubmissionId)) request.controller.abort(new PluginError("PLUGIN_INACTIVE"));
        }
    }), [session]);
    useEffect(() => session.on("document.committed", (event) => {
        if (event.operation === "transact" && !event.removedNodeIds?.length) return;
        if (event.operation === "undo" || event.operation === "redo") {
            // History keeps references to unchanged node data. An edit elsewhere
            // must not interrupt a POST, discard a pending receipt or drop an image.
            const before = session.getHistory()[event.operation === "undo" ? "future" : "past"].at(-1);
            const previous = new Map(before?.nodes.map(node => [node.id, node]));
            const current = new Map(session.getSnapshot().nodes.map(node => [node.id, node]));
            for (const request of generationRequestsRef.current.values()) {
                const was = previous.get(request.targetNodeId);
                const now = current.get(request.targetNodeId);
                if (!was || !now || was.type !== now.type || !sameActiveGenerationMetadata(was.metadata, now.metadata)) request.controller.abort();
            }
            return;
        }
        for (const request of generationRequestsRef.current.values()) {
            if (request.mediaTarget && request.mediaTarget.revision < event.revision && event.removedNodeIds?.some((id) => id === request.targetNodeId || id === request.originNodeId)) {
                request.controller.abort(new PluginError("PLUGIN_INACTIVE"));
            }
        }
    }), [session]);


    const startGenerationRequest = useMemo(() => startNodeGenerationRequest.bind(null, generationRequestsRef.current, session.signal), [session]);

    const finishGenerationRequest = useCallback((targetNodeId: string, controller: AbortController) => {
        task.finish(targetNodeId, controller.signal);
        const request = generationRequestsRef.current.get(targetNodeId);
        if (request?.controller !== controller || controller.signal.reason?.message === "task-stop") return false;
        request.release();
        generationRequestsRef.current.delete(targetNodeId);
        return true;
    }, []);

    const releaseWebSubmission = useCallback((nodeId: string, submissionId: string, error?: unknown) => {
        if (session.signal.aborted || session.getSnapshot().nodes.find((node) => node.id === nodeId)?.metadata?.webVideoSubmissionId !== submissionId) return;
        const request = generationRequestsRef.current.get(nodeId);
        if (request?.webVideoSubmissionId === submissionId) request.webVideoSubmissionId = undefined;
        setGenerationNodes((nodes) => nodes.map((node) => {
            if (node.id !== nodeId) return node;
            const reset = resetWebVideoSubmission(node);
            if (!error || isGenerationCanceled(error)) return reset;
            const uncertain = error instanceof ModelExecutionError && ["CGER_REVIEW_REQUIRED", "MODEL_TIMEOUT", "MODEL_NETWORK", "MODEL_BAD_GATEWAY", "MODEL_BUSY"].includes(error.code);
            return { ...reset, metadata: { ...reset.metadata, errorDetails: generationErrorMessage(error),
                cgerRecoveryId: uncertain ? submissionId : undefined } };
        }));
    }, [session, setGenerationNodes]);

    const mediaReceipt = useCallback((nodeId: string, signal: AbortSignal, taskId: string | undefined, onAccepted: () => void) => {
        if (taskId && !task.canApply(taskId, nodeId, signal)) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
        return { onAccepted: () => {
            // 图已受理，发布通知抛错也能确认当前任务的结果。
            if (taskId) task.applied(taskId, signal);
            onAccepted();
        } };
    }, [task.canApply, task.applied]);

    const observeWebVideo = useCallback(async (request: CanvasGenerationRequest, binding: CanvasWebVideoTask, options?: { previous?: CanvasWebVideoTask; originalFingerprint?: string; onAccepted?: () => void }) => {
        const { signal } = request.controller;
        request.webVideoTask = binding;
        let accepted = false;
        try {
            await readWebVideoTaskResult(session, binding, () => useConfigStore.getState().config, signal, (video) => applyResult(binding.nodeId, "video", signal, (nodes) =>
                nodes.map((node) => isWebVideoTaskOwner(projectId, node, binding) && sameWebVideoTask(node.metadata?.webVideoTask, binding) ? applyGeneratedVideo(node, video) : node),
                binding.id,
            ), { expected: options?.previous ?? null, originalFingerprint: options?.originalFingerprint, onAccepted: () => { accepted = true; options?.onAccepted?.(); } });
        } catch (error) {
            if (accepted) throw error;
            signal.throwIfAborted();
            session.signal.throwIfAborted();
            const current = session.getSnapshot().nodes.find((node) => node.id === binding.nodeId);
            if (!current || !isWebVideoTaskOwner(projectId, current, binding) || !sameWebVideoTask(current.metadata?.webVideoTask, binding) || generationRequestsRef.current.get(binding.nodeId) !== request) throw new PluginError("PLUGIN_INACTIVE", { cause: error });
            const failed = isVideoTaskFailed(error);
            const errorDetails = generationErrorMessage(error);
            setGenerationNodes((nodes) => nodes.map((node) => node.id === binding.nodeId
                ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_ERROR, errorDetails, webVideoTask: failed ? undefined : binding } } : node));
            throw error;
        }
    }, [projectId, session, applyResult, setGenerationNodes]);

    const completeAudioNodeTask = useCallback(async (nodeId: string, sourceId: string, config: AiConfig, prompt: string, signal: AbortSignal, onAccepted: () => void) => {
        const request = generationRequestsRef.current.get(nodeId);
        if (!request || request.controller.signal !== signal || session.getSnapshot().nodes.find((node) => node.id === nodeId)?.type !== CanvasNodeType.Audio) throw new PluginError("PLUGIN_INACTIVE");
        request.mediaTarget = { type: CanvasNodeType.Audio, revision: session.getSnapshot().revision };
        const options = task.options(nodeId, sourceId, signal);
        const result = await requestAudioGeneration(config, prompt, options);
        await session.commitMediaResult({ input: result }, signal, (audio) => applyResult(nodeId, "audio", signal, (nodes) =>
            nodes.map((node) => node.id === nodeId && node.type === CanvasNodeType.Audio
                ? { ...node, metadata: { ...node.metadata, ...audioMetadata(audio), prompt, ...buildAudioGenerationMetadata(config) } } : node), options.taskId),
            mediaReceipt(nodeId, signal, options.taskId, onAccepted));
    }, [session, task.options, applyResult, mediaReceipt]);

    const completeVideoNodeTask = useCallback(
        async (nodeId: string, submissionId: string | undefined, config: AiConfig, prompt: string, images: Parameters<typeof createVideoGenerationTask>[2], signal: AbortSignal, onAccepted: () => void, extra: CanvasNodeData["metadata"] = {}, videos: ReferenceVideo[] = [], audios: ReferenceAudio[] = [], payment?: Parameters<typeof spendReserved>[0]) => {
            const request = generationRequestsRef.current.get(nodeId);
            if (!request || request.controller.signal !== signal) throw new PluginError("PLUGIN_INACTIVE");
            signal.throwIfAborted();
            request.mediaTarget = { type: CanvasNodeType.Video, revision: session.getSnapshot().revision };
            if (submissionId) {
                const node = session.getSnapshot().nodes.find((item) => item.id === nodeId);
                if (node?.type !== CanvasNodeType.Video || node.metadata?.webVideoSubmissionId !== submissionId) throw new PluginError("PLUGIN_INACTIVE");
                request.webVideoSubmissionId = submissionId;
            }
            const options = task.options(nodeId, request.originNodeId, signal);
            const originalFingerprint = submissionId ? await videoChannelFingerprint(config, config.model || config.videoModel, submissionId) : undefined;
            const cgerSubmissionId = submissionId && originalFingerprint
                ? await reserveOrder(session, nodeId, config, submissionId, originalFingerprint) : undefined;
            signal.throwIfAborted();
            const reservedVideo = payment ? spendReserved(payment, cgerSubmissionId, signal, session, config.model) : undefined;
            const videoTask = await createVideoGenerationTask(config, prompt, images, { ...options, videos, audios, cgerSubmissionId, reservedVideo });
            signal.throwIfAborted();
            if (generationRequestsRef.current.get(nodeId) !== request) throw new PluginError("PLUGIN_INACTIVE");
            if (videoTask.result) {
                const progress = trackVideo(projectId, nodeId, signal);
                try {
                    const source = await resolveGeneratedVideo(videoTask.result, signal, progress.show, !!cgerSubmissionId);
                    await session.commitMediaResult(source, signal, (video) => {
                        request.webVideoSubmissionId = undefined;
                        return applyResult(nodeId, "video", signal, (nodes) => nodes.map((node) =>
                            node.id === nodeId && node.type === CanvasNodeType.Video && node.metadata?.webVideoSubmissionId === submissionId && !node.metadata?.webVideoTask ? applyGeneratedVideo(node, video) : node), options.taskId);
                    }, mediaReceipt(nodeId, signal, options.taskId, onAccepted));
                } finally {
                    progress.clear();
                }
                return;
            }
            if (submissionId) {
                const binding: CanvasWebVideoTask = { projectId, nodeId, sourceId: request.originNodeId, runId: submissionId, id: videoTask.id, model: videoTask.model, scriptId: videoTask.scriptId, script: videoTask.script, paused: false };
                await observeWebVideo(request, binding, { originalFingerprint, onAccepted });
                return;
            }
            if (videoTask.id !== options.taskId) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
            const result = await waitForVideoGenerationTask(config, videoTask, options);
            await session.commitMediaResult(await resolveGeneratedVideo(result, signal), signal, (video) => applyResult(nodeId, "video", signal, (nodes) => nodes.map((item) =>
                item.id === nodeId && item.type === CanvasNodeType.Video ? applyGeneratedVideo(item, video, { prompt, model: config.model, ...extra }) : item), videoTask.id), mediaReceipt(nodeId, signal, options.taskId, onAccepted));
        },
        [projectId, session, observeWebVideo, applyResult, mediaReceipt],
    );

    const pollVideoNodeTask = useCallback(
        async (node: CanvasNodeData, automatic = false, parentSignal?: AbortSignal) => {
            const saved = node.metadata?.webVideoTask;
            if (!saved || !isWebVideoTaskOwner(projectId, node, saved)) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
            if (models.tasks) throw new ModelExecutionError("MODEL_CONFIG_MISSING");
            if (automatic && saved.paused) return;
            const active = generationRequestsRef.current.get(node.id);
            if (active && !active.controller.signal.aborted) throw new PluginError("PLUGIN_INACTIVE");
            const controller = startGenerationRequest(node.id, saved.sourceId, node.id, new AbortController(), parentSignal);
            const request = generationRequestsRef.current.get(node.id)!;
            setRunningNodeId(node.id);
            try {
                await observeWebVideo(request, saved.paused ? { ...saved, paused: false } : saved, { previous: saved });
            } catch (error) {
                if (!automatic && !controller.signal.aborted && !session.signal.aborted && error instanceof ModelExecutionError && error.code === "MODEL_CONFIG_MISSING") openConfigDialog(true, "builtin:channels", saved.model);
                throw error;
            } finally {
                if (finishGenerationRequest(node.id, controller)) setRunningNodeId((current) => current === node.id ? null : current);
            }
        },
        [projectId, session, finishGenerationRequest, openConfigDialog, startGenerationRequest, observeWebVideo],
    );

    const recoverOrder = useCallback(async (node: CanvasNodeData, model: string, runId: string, id: string, originalFingerprint: string, script: string, generationSubmittedAt: number | undefined) => {
        if (models.tasks || generationRequestsRef.current.has(node.id)) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
        const controller = startGenerationRequest(node.id, node.id, node.id, new AbortController(), session.signal);
        const request = generationRequestsRef.current.get(node.id)!;
        try {
            const binding = { projectId, nodeId: node.id, sourceId: node.id, runId, id, model, scriptId: "cger-video", script, paused: false };
            setGenerationNodes(nodes => nodes.map(item => item.id === node.id ? { ...item, metadata: { ...item.metadata,
                generationSubmittedAt, webVideoSubmissionId: runId, webVideoTask: undefined, status: NODE_STATUS_LOADING, errorDetails: undefined } } : item));
            await observeWebVideo(request, binding, { originalFingerprint });
        } finally { finishGenerationRequest(node.id, controller); }
    }, [projectId, session, startGenerationRequest, finishGenerationRequest, setGenerationNodes, observeWebVideo]);
    const recovery = useVideoRecovery(session, recoverOrder);

    const stopGenerationByRunningId = useCallback(async (runningId: string, original?: ReadonlySet<AbortController>) => {
        let historyChanged = false;
        const unsubscribe = session.on("document.committed", ({ operation }) => { if (operation === "undo" || operation === "redo") historyChanged = true; });
        const stop = async (nodeId: string, signal: AbortSignal) => {
            const request = generationRequestsRef.current.get(nodeId);
            const binding = request?.webVideoTask;
            if (!binding) {
                if (!request?.webVideoSubmissionId || request.controller.signal !== signal) return task.stop(nodeId, signal);
                const submissionId = request.webVideoSubmissionId;
                releaseWebSubmission(nodeId, submissionId);
                await session.flush();
                return false;
            }
            if (request.controller.signal !== signal) return false;
            await saveWebVideoTask(session, { ...binding, paused: true }, session.signal, binding);
            return true;
        };
        try {
            await stopNodeGenerationRequests(runningId, generationRequestsRef.current, stop, (ids, finished) => {
                if (session.signal.aborted) return;
                setRunningNodeId((current) => current !== null && finished.has(current) ? null : current);
                if (!ids.size || historyChanged) return;
                setGenerationNodes((prev) => prev.map((node) => {
                    if (!ids.has(node.id) || node.metadata?.tasks?.length || node.metadata?.status !== NODE_STATUS_LOADING) return node;
                    return { ...node, metadata: {
                        ...node.metadata, status: NODE_STATUS_IDLE, errorDetails: undefined,
                        images: node.metadata.images?.map((image) => image.status === NODE_STATUS_LOADING ? { ...image, status: NODE_STATUS_ERROR, errorDetails: "请求已取消" } : image),
                        texts: node.metadata.texts?.map((text) => text.status === NODE_STATUS_LOADING ? { ...text, status: NODE_STATUS_ERROR, errorDetails: "请求已取消" } : text),
                    } };
                }));
            }, original);
        } finally {
            unsubscribe();
        }
    }, [session, setGenerationNodes, releaseWebSubmission, task.stop]);


    const syncTasksNow = useCallback(async (input?: { nodeId?: string; silent?: boolean }) => {
        if (session.signal.aborted) return { synced: 0, active: 0 };
        const filterNodeId = input?.nodeId;
        notifyRuntimeWake("manual-sync");
        let synced = 0;
        if (models.tasks) {
            synced += await task.reconcileNow({ manual: true, nodeId: filterNodeId }).catch(() => 0);
            for (const node of session.getSnapshot().nodes) {
                if (filterNodeId && node.id !== filterNodeId) continue;
                const bindings = node.metadata?.tasks?.filter((binding) => isCanvasTaskBinding(projectId, node, binding));
                if (!bindings?.length) continue;
                const existing = generationRequestsRef.current.get(node.id);
                if (existing && !existing.controller.signal.aborted) continue;
                const controller = startGenerationRequest(node.id, bindings[0].sourceId);
                void task.restore({ ...node, metadata: { ...node.metadata, tasks: bindings } }, controller, true)
                    .catch(() => undefined)
                    .finally(() => finishGenerationRequest(node.id, controller));
            }
        } else {
            await recovery.recoverAllMissing(true, filterNodeId);
            for (const node of session.getSnapshot().nodes) {
                if (filterNodeId && node.id !== filterNodeId) continue;
                if (!hasResumableVideoTask(projectId, node, false) && !pendingVideoDownload(node)) continue;
                const existing = generationRequestsRef.current.get(node.id);
                if (existing && !existing.controller.signal.aborted) continue;
                webWatchdogBackoffRef.current.delete(node.id);
                void handlers.current.pollVideoNodeTask(node, true).catch(() => undefined);
            }
        }
        const active = session.getSnapshot().nodes.filter((n) => {
            if (filterNodeId && n.id !== filterNodeId) return false;
            return n.metadata?.status === NODE_STATUS_LOADING ||
                Boolean(n.metadata?.tasks?.length) ||
                hasResumableVideoTask(projectId, n, Boolean(models.tasks)) ||
                pendingVideoDownload(n) ||
                missingOrder(n);
        }).length;
        if (!input?.silent) {
            if (synced > 0) {
                toast.success(`已同步回显 ${synced} 项生成结果`, workbenchMessageOptions.success);
            } else if (active > 0) {
                toast.info(`已主动核对 ${active} 项在途任务，仍在生成中（零重复扣费）`, workbenchMessageOptions.info);
            } else {
                toast.success("所有生成结果均已同步至最新", workbenchMessageOptions.success);
            }
        }
        return { synced, active };
    }, [finishGenerationRequest, projectId, recovery, session, startGenerationRequest, task]);

    useEffect(() => {
        const restoreLocalBindings = () => {
            if (!models.tasks || session.signal.aborted) return;
            for (const node of session.getSnapshot().nodes) {
                const bindings = node.metadata?.tasks?.filter((binding) => isCanvasTaskBinding(projectId, node, binding));
                if (!bindings?.length) continue;
                const existing = generationRequestsRef.current.get(node.id);
                if (existing && !existing.controller.signal.aborted) continue;
                const controller = startGenerationRequest(node.id, bindings[0].sourceId);
                void task.restore({ ...node, metadata: { ...node.metadata, tasks: bindings } }, controller).catch((error) => {
                    if (!controller.signal.aborted && !session.signal.aborted) toast.error(generationErrorMessage(error), workbenchMessageOptions.error);
                }).finally(() => finishGenerationRequest(node.id, controller));
            }
        };
        if (models.tasks) {
            restoreLocalBindings();
            const unsubscribeHistory = session.on("document.committed", ({ operation }) => {
                if (operation === "undo" || operation === "redo") {
                    restoreLocalBindings();
                    void task.reconcileNow().catch(() => undefined);
                }
            });
            return () => { unsubscribeHistory(); };
        }
        const recoverWebVideos = (bypassCooldown = false, includePausedDownload = false) => {
            const now = Date.now();
            for (const node of session.getSnapshot().nodes) {
                if (!hasResumableVideoTask(projectId, node, false)) continue;
                const details = node.metadata?.errorDetails;
                const cger = node.metadata?.webVideoTask?.scriptId === "cger-video";
                const manualOnlyDownload = node.metadata?.status === NODE_STATUS_ERROR && (details === videoStorageFull || (!cger && details === videoDownloadPending));
                if (manualOnlyDownload && !includePausedDownload) continue;
                const legacyIncompleteDownload = node.metadata?.status === NODE_STATUS_ERROR && Boolean(details?.includes("视频已生成，但下载未完成"));
                if (!cger && legacyIncompleteDownload && !bypassCooldown && !includePausedDownload) continue;
                const active = generationRequestsRef.current.get(node.id);
                if (active && !active.controller.signal.aborted) continue;
                const backoff = webWatchdogBackoffRef.current.get(node.id);
                if (!bypassCooldown && backoff) {
                    const waitMs = Math.min(60_000, 10_000 * 2 ** Math.max(0, backoff.count - 1));
                    if (now >= backoff.lastAt && now - backoff.lastAt < waitMs) continue;
                }
                webWatchdogBackoffRef.current.set(node.id, { lastAt: now, count: bypassCooldown ? 1 : (backoff?.count ?? 0) + 1 });
                void handlers.current.pollVideoNodeTask(node, true).then(() => {
                    webWatchdogBackoffRef.current.delete(node.id);
                }).catch((error) => {
                    if (!bypassCooldown && !session.signal.aborted && !isGenerationCanceled(error) && (backoff?.count ?? 0) === 0) {
                        toast.error(generationErrorMessage(error), workbenchMessageOptions.error);
                    }
                });
            }
        };
        recoverWebVideos(false);

        let webWatchdogTimer: ReturnType<typeof setInterval> | undefined;
        const syncWebWatchdogTimer = () => {
            const needsWatch = !session.signal.aborted && session.getMetadataNodes().some((node) =>
                hasResumableVideoTask(projectId, node, false) || pendingVideoDownload(node) || (missingOrder(node) && Boolean(node.metadata?.cgerRecoveryId)),
            );
            if (needsWatch && webWatchdogTimer === undefined) {
                webWatchdogTimer = setInterval(() => {
                    // No graph edits or online event are required to resume a lost receipt.
                    void recovery.recoverAllMissing(false);
                    recoverWebVideos(false);
                }, 9_000);
                (webWatchdogTimer as unknown as { unref?: () => void }).unref?.();
            } else if (!needsWatch && webWatchdogTimer !== undefined) {
                clearInterval(webWatchdogTimer);
                webWatchdogTimer = undefined;
            }
        };
        syncWebWatchdogTimer();
        const unsubscribeGraph = session.subscribe(syncWebWatchdogTimer);
        const unsubscribeWake = subscribeRuntimeWake((reason) => {
            recoverWebVideos(reason === "online" || reason === "manual-sync" || reason === "system-resume" || reason === "clock-jump", reason === "manual-sync");
        });
        const unsubscribe = session.on("document.committed", ({ operation }) => {
            if (operation !== "undo" && operation !== "redo") return;
            const nodes = session.getSnapshot().nodes;
            const active = new Set<string>();
            for (const req of generationRequestsRef.current.values()) {
                if (!req.controller.signal.aborted) active.add(req.targetNodeId);
            }
            const restored = resetInterruptedGeneration(nodes, projectId, false, active);
            if (restored.some((node, i) => node !== nodes[i])) setGenerationNodes(restored);
            recoverWebVideos(false);
        });
        return () => {
            if (webWatchdogTimer !== undefined) clearInterval(webWatchdogTimer);
            unsubscribeGraph();
            unsubscribeWake();
            unsubscribe();
        };
        // 配置和普通编辑更新不会自行恢复或新建任务。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [session]);


    const handleGenerateNode = useCallback(
        async (nodeId: string, mode: CanvasNodeGenerationMode, prompt: string, commandContext: CommandContext) => {
            const commitCanvas = (ops: CanvasDocumentOp[], nodeIds?: string[]) => commitHostTransaction(commandContext.canvas!, ops, nodeIds ? { selection: { nodeIds, connectionId: null } } : undefined);
            const sourceNode = nodesRef.current.find((node) => node.id === nodeId);
            if (!sourceNode) throw new PluginError("PLUGIN_NOT_FOUND");
            if (sourceNode.type === CanvasNodeType.Audio && sourceNode.metadata?.googleMusic) throw new PluginError("CANVAS_MUSIC_MANUAL");
            const definition = getNodeDefinition(sourceNode.type);
            if ((definition?.useBuiltinPanel && definition.useBuiltinPanel.mode !== mode) || sourceNode.type === CanvasNodeType.Group) throw new PluginError("PLUGIN_OPERATION_FAILED");
            if (mode === "video" && !models.tasks && missingOrder(sourceNode) && !sourceNode.metadata?.webVideoTask) {
                toast.warning("请先找回原单。若要另付费生成，请另建版本。", workbenchMessageOptions.warning);
                return;
            }
            if (mode === "video" && !models.tasks && sourceNode.metadata?.webVideoTask) {
                if (!generationRequestsRef.current.has(nodeId)) await pollVideoNodeTask(sourceNode, false, session.signal);
                return;
            }
            assertCanSubmit(session, nodeId);
            const generationConfig = buildGenerationConfig(effectiveConfig, sourceNode, mode);
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true, "builtin:channels", generationConfig.model);
                throw new ModelExecutionError("MODEL_CONFIG_MISSING");
            }

            // useBuiltinPanel.writeBackToSelf reuses built-in generation while writing the result back to the plugin node.
            // Image mode currently supports display-only nodes such as panoramas, with a useBuiltinPanel.promptPrefix.
            const builtinPanel = definition?.useBuiltinPanel;
            if (builtinPanel?.writeBackToSelf && builtinPanel.mode === "image") {
                const panel = capturePanel(nodeId);
                const scene = prompt;
                if (!scene) throw new PluginError("PLUGIN_OPERATION_FAILED");
                const fullPrompt = (builtinPanel.promptPrefix || "") + scene;
                const fixedRatio = builtinPanel.imageAspectRatio;
                const scale = inferMediaScale(generationConfig.size);
                const imageConfig = fixedRatio ? { ...generationConfig, size: computeMediaSize(scale === "auto" ? "2k" : scale, fixedRatio) } : generationConfig;
                const context = buildNodeGenerationContext(nodeId, nodesRef.current, connectionsRef.current, fullPrompt, projectScope);
                await checkGenerationBalance(session, sourceNode, { ...imageConfig, count: "1" }, false, commandContext.signal);
                commandContext.signal.throwIfAborted();
                assertCanSubmit(session, nodeId);
                setRunningNodeId(nodeId);
                // 提交后后台请求生命周期只绑定项目会话（session.signal + 资源插件生命周期），绝不绑定短命 UI commandContext.signal！
                const controller = startGenerationRequest(nodeId, nodeId, nodeId, new AbortController(), AbortSignal.any([session.signal, context.signal]));
                generationRequestsRef.current.get(nodeId)!.mediaTarget = { type: sourceNode.type, revision: session.getSnapshot().revision };
                let accepted = false;
                try {
                    await commitCanvas([{ type: "update_node", id: nodeId, metadata: { mediaKind: "image", prompt: scene, composerContent: scene, generationSubmittedAt: Date.now(), status: NODE_STATUS_LOADING, errorDetails: undefined } }]);
                    const refs = context.referenceImages;
                    const options = task.options(nodeId, nodeId, controller.signal);
                    const image = refs.length
                        ? await requestEdit({ ...imageConfig, count: "1" }, context.prompt, refs, options).then((items) => items[0])
                        : await requestGeneration({ ...imageConfig, count: "1" }, context.prompt, options).then((items) => items[0]);
                    const applied = await applyImageResult({ nodeId, signal: controller.signal, taskId: options.taskId }, image.dataUrl, (prev, uploaded) => {
                        if (getNodeDefinition(sourceNode.type) !== definition) throw new PluginError("PLUGIN_INACTIVE");
                        return prev.map((node) => node.id === nodeId && node.type === sourceNode.type ? { ...node, metadata: { ...node.metadata, ...imageMetadata(uploaded), prompt: scene, composerContent: scene, model: generationConfig.model, status: NODE_STATUS_SUCCESS, errorDetails: undefined } } : node);
                    }, () => { accepted = true; });
                    if (!applied) throw new PluginError("PLUGIN_INACTIVE");
                    if (panel && getNodeDefinition(sourceNode.type) === definition) panel.close();
                } catch (error) {
                    if (!accepted && !controller.signal.aborted && !isGenerationCanceled(error) && getNodeDefinition(sourceNode.type) === definition) {
                        const errorDetails = generationErrorMessage(error);
                        setGenerationNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_ERROR, errorDetails } } : node)));
                    }
                    throw error;
                } finally {
                    if (finishGenerationRequest(nodeId, controller)) setRunningNodeId((current) => current === nodeId ? null : current);
                }
                return;
            }

            const sourceTextContent = sourceNode.type === CanvasNodeType.Text ? sourceNode.metadata?.content || "" : "";
            const editingTextNode = mode === "text" && Boolean(sourceTextContent);
            const sourceResource = readNodeResource(sourceNode, "execute", projectScope);
            const mentionReferences = buildNodeMentionReferences(sourceNode, nodesRef.current, connectionsRef.current, projectScope);
            const boundPrompt = mode === "video" && sourceNode.metadata?.videoPromptPolicy === "saved" ? prompt : bindMentions(prompt, mentionReferences);
            const video = mode === "video" ? videoContext(sourceNode, nodesRef.current, connectionsRef.current, boundPrompt, "execute", projectScope) : undefined;
            if (video) {
                const plan = videoRequestPlan(generationConfig, video.prompt, video.referenceImages, video.referenceVideos, video.referenceAudios);
                const errors = [...video.errors, ...plan.errors];
                if (errors.length) throw new ModelExecutionError("MODEL_FAILED", errors.join(" "));
            }
            const generationContext = video ?? buildNodeGenerationContext(nodeId, nodesRef.current, connectionsRef.current, editingTextNode ? `请根据要求修改以下文本。\n\n原文：\n${sourceTextContent}\n\n修改要求：\n${boundPrompt}` : boundPrompt, projectScope);
            const webVideoSubmissionId = mode === "video" && !models.tasks ? crypto.randomUUID() : undefined;
            const target = sourceNode.type === mode ? sourceNode : createCanvasNode(mode, {
                x: sourceNode.position.x + sourceNode.width + 96 + getNodeSpec(mode).width / 2,
                y: sourceNode.position.y + sourceNode.height / 2,
            });
            const rootId = target.id;
            const effectivePrompt = generationContext.prompt;
            const sourceReference = sourceResource?.kind === "image" && (sourceResource.storageKey || sourceResource.url)
                ? [{ id: sourceNode.id, name: `${sourceNode.title || sourceNode.id}.png`, type: sourceNode.metadata?.mimeType || "image/png", dataUrl: sourceResource.url, storageKey: sourceResource.storageKey }] : [];
            const referenceImages = [...new Map((hasExplicitImageMention(boundPrompt) ? [...generationContext.referenceImages, ...sourceReference] : [...sourceReference, ...generationContext.referenceImages]).map((image) => [image.id, image])).values()];
            const production = (mode === "image" || mode === "video") && rootId === nodeId
                ? await checkProduction(session, { node: sourceNode, prompt: effectivePrompt, composer: boundPrompt,
                    config: generationConfig, images: mode === "image" ? referenceImages : generationContext.referenceImages,
                    videos: generationContext.referenceVideos, audios: generationContext.referenceAudios, signal: commandContext.signal }, ask)
                : null;
            if (production === undefined) return;
            const payment = video && rootId === nodeId ? await preparePayment(session, nodeId, commandContext.signal,
                generationConfig, effectivePrompt, video.referenceImages, video.referenceVideos, video.referenceAudios) : undefined;
            if (payment === false) return;
            if (!payment) await checkGenerationBalance(session, sourceNode, generationConfig, mode === "video" && generationContext.referenceVideos.length > 0, commandContext.signal,
                video ? planSpec(videoRequestPlan(generationConfig, effectivePrompt, video.referenceImages, video.referenceVideos, video.referenceAudios)) : undefined);
            commandContext.signal.throwIfAborted();
            assertCanSubmit(session, nodeId);
            production?.guard();
            setRunningNodeId(nodeId);
            const controller = startGenerationRequest(nodeId, nodeId, nodeId, new AbortController(), AbortSignal.any([session.signal, generationContext.signal, ...(sourceResource ? [sourceResource.signal] : [])]));
            const begin = (metadata: CanvasNodeMetadata) => {
                const changes = { generationSubmittedAt: Date.now(), status: NODE_STATUS_LOADING, errorDetails: undefined, tasks: undefined, prompt: effectivePrompt, composerContent: boundPrompt, ...metadata, ...production?.metadata };
                if (rootId === nodeId) {
                    commitCanvas([{ type: "update_node", id: nodeId, metadata: changes }]);
                } else {
                    commitCanvas([
                        { type: "add_node", node: { ...target, metadata: { ...target.metadata, ...changes } } },
                        { type: "connect_nodes", connection: { id: nanoid(), fromNodeId: nodeId, toNodeId: rootId } },
                    ]);
                    startGenerationRequest(rootId, nodeId, nodeId, controller);
                }
                controller.signal.throwIfAborted();
            };
            let resultAccepted = false;
            try {
                if (!effectivePrompt && (mode === "audio" || mode === "text" && !generationContext.referenceImages.length)) throw new PluginError("PLUGIN_OPERATION_FAILED");
                if (mode === "image") {
                    const count = getGenerationCount(generationConfig.count);
                    const generationType = referenceImages.length ? ("edit" as const) : ("generation" as const);
                    const generationMetadata = buildImageGenerationMetadata(generationType, generationConfig, count, referenceImages);
                    const imageConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
                    const imageIds = Array.from({ length: count }, () => nanoid());
                    begin({
                        ...generationMetadata,
                        images: imageIds.map((id) => ({ id, status: NODE_STATUS_LOADING, content: "", naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "" })),
                        primaryImageId: undefined,
                    });
                    generationRequestsRef.current.get(rootId)!.mediaTarget = { revision: session.getSnapshot().revision, type: CanvasNodeType.Image, originType: sourceNode.type };
                    setDialogNodeId(nodeId);

                    let hasFailure = false;
                    let firstError = "";
                    const completed = await Promise.allSettled(
                        imageIds.map(async (imageId) => {
                            const slot = new AbortController();
                            const options = task.options(rootId, nodeId, controller.signal, imageId, slot);
                            const signal = options.signal!;
                            const check = () => {
                                if (!session.getSnapshot().nodes.find((item) => item.id === rootId)?.metadata?.images?.some((image) => image.id === imageId)) slot.abort(new PluginError("PLUGIN_INACTIVE"));
                            };
                            const release = session.subscribe(check);
                            let accepted = false;
                            try {
                                check();
                                signal.throwIfAborted();
                                const image = referenceImages.length
                                    ? await requestEdit({ ...generationConfig, count: "1" }, effectivePrompt, referenceImages, options).then((items) => items[0])
                                    : await requestGeneration({ ...generationConfig, count: "1" }, effectivePrompt, options).then((items) => items[0]);
                                const applied = await applyImageResult({ nodeId: rootId, signal, taskId: options.taskId }, image.dataUrl, (prev, uploaded) => {
                                    const imageSize = fitNodeSize(uploaded.width, uploaded.height, imageConfig.width, imageConfig.height);
                                    const item: CanvasNodeImage = { id: imageId, status: NODE_STATUS_SUCCESS, content: uploaded.url ?? "", storageKey: uploaded.storageKey, naturalWidth: uploaded.width, naturalHeight: uploaded.height, bytes: uploaded.bytes, mimeType: uploaded.mimeType };
                                    return prev.map((node) => {
                                        if (node.id !== rootId || !node.metadata?.images?.some((image) => image.id === imageId)) return node;
                                        const images = node.metadata?.images?.map((image) => (image.id === imageId ? item : image)) || [];
                                        if (node.metadata?.primaryImageId) return { ...node, metadata: { ...node.metadata, images } };
                                        const center = { x: node.position.x + node.width / 2, y: node.position.y + node.height / 2 };
                                        return {
                                            ...node,
                                            position: { x: center.x - imageSize.width / 2, y: center.y - imageSize.height / 2 },
                                            ...imageSize,
                                            metadata: {
                                                ...node.metadata,
                                                content: item.content,
                                                storageKey: item.storageKey,
                                                naturalWidth: item.naturalWidth,
                                                naturalHeight: item.naturalHeight,
                                                bytes: item.bytes,
                                                mimeType: item.mimeType,
                                                images,
                                                primaryImageId: imageId,
                                            },
                                        };
                                    });
                                }, () => { accepted = true; resultAccepted = true; });
                                if (!applied) throw new PluginError("PLUGIN_INACTIVE");
                                signal.throwIfAborted();
                                return true;
                            } catch (error) {
                                if (accepted) throw error;
                                if (signal.aborted || isGenerationCanceled(error)) return false;
                                const errorDetails = generationErrorMessage(error);
                                if (!firstError) firstError = errorDetails;
                                hasFailure = true;
                                setGenerationNodes((prev) => prev.map((node) => (node.id === rootId ? { ...node, metadata: { ...node.metadata, images: node.metadata?.images?.map((image) => (image.id === imageId ? { ...image, status: NODE_STATUS_ERROR, errorDetails } : image)) } } : node)));
                            } finally { release(); task.finish(rootId, signal); }
                            return false;
                        }),
                    );
                    controller.signal.throwIfAborted();
                    const failedReceipt = completed.find((result) => result.status === "rejected");
                    if (!resultAccepted && !hasFailure) throw failedReceipt?.reason ?? new PluginError("PLUGIN_INACTIVE");
                    setGenerationNodes((prev) =>
                        prev.map((node) =>
                            node.id === rootId
                                ? { ...node, metadata: { ...node.metadata, status: resultAccepted ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR, errorDetails: resultAccepted ? undefined : firstError || "全部图片生成失败" } }
                                : node,
                        ),
                    );
                    if (failedReceipt) throw failedReceipt.reason;
                    if (hasFailure) toast.error(resultAccepted ? "部分图片生成失败 · " + firstError : firstError || "生成失败", workbenchMessageOptions.error);
                    if (!resultAccepted) throw new ModelExecutionError("MODEL_FAILED", firstError || undefined);
                    if (!hasFailure) void production?.record().catch(() => {});
                    return;
                }

                if (mode === "video") {
                    const metadata = {
                        webVideoSubmissionId, lastVideoCheckId: webVideoSubmissionId, webVideoTask: undefined, model: generationConfig.model, size: generationConfig.size,
                        seconds: generationConfig.videoSeconds, vquality: generationConfig.vquality, generateAudio: generationConfig.videoGenerateAudio,
                        watermark: generationConfig.videoWatermark, videoMode: generationConfig.videoMode, references: generationReferences(generationContext),
                    };
                    begin(metadata);
                    await completeVideoNodeTask(rootId, webVideoSubmissionId, generationConfig, effectivePrompt, generationContext.referenceImages, controller.signal, () => { resultAccepted = true; }, metadata, generationContext.referenceVideos, generationContext.referenceAudios, payment);
                    if (resultAccepted) void production?.record().catch(() => {});
                    return;
                }
                if (mode === "audio") {
                    begin(buildAudioGenerationMetadata(generationConfig));
                    await completeAudioNodeTask(rootId, nodeId, generationConfig, effectivePrompt, controller.signal, () => { resultAccepted = true; });
                    return;
                }

                const textCount = getGenerationCount(String(sourceNode.metadata?.textCount || 1));
                const textIds = Array.from({ length: textCount }, () => nanoid());
                begin({
                    model: generationConfig.model, reasoningEffort: generationConfig.reasoningEffort, textCount,
                    texts: textIds.map((id) => ({ id, status: NODE_STATUS_LOADING, content: "" })), primaryTextId: textIds[0],
                });
                setDialogNodeId(nodeId);
                const results = await Promise.all(
                    textIds.map(async (textId): Promise<CanvasNodeText | null> => {
                        let streamed = "";
                        try {
                            const options = task.options(rootId, nodeId, controller.signal, textId);
                            const answer = await requestImageQuestion(
                                generationConfig,
                                buildNodeResponseMessages({ ...generationContext, prompt: effectivePrompt }),
                                (text) => {
                                    if (controller.signal.aborted || options.taskId && !task.canApply(options.taskId, rootId, controller.signal)) return;
                                    streamed = text;
                                    setGenerationNodes((prev) =>
                                        prev.map((node) =>
                                            node.id === rootId
                                                ? {
                                                      ...node,
                                                      metadata: {
                                                          ...node.metadata,
                                                          ...(node.metadata?.primaryTextId === textId ? { content: text } : {}),
                                                          texts: node.metadata?.texts?.map((item) => (item.id === textId ? { ...item, content: text } : item)),
                                                      },
                                                  }
                                                : node,
                                        ),
                                    );
                                },
                                options,
                            );
                            const content = answer || streamed;
                            applyResult(rootId, "text", controller.signal, (prev) =>
                                prev.map((node) =>
                                    node.id === rootId && node.metadata?.texts?.some((item) => item.id === textId)
                                        ? {
                                              ...node,
                                              metadata: {
                                                  ...node.metadata,
                                                  ...(node.metadata?.primaryTextId === textId ? { content } : {}),
                                                  texts: node.metadata?.texts?.map((item) => (item.id === textId ? { ...item, content, status: NODE_STATUS_SUCCESS } : item)),
                                              },
                                          }
                                        : node,
                                ),
                                options.taskId,
                            );
                            return { id: textId, status: NODE_STATUS_SUCCESS, content } satisfies CanvasNodeText;
                        } catch (error) {
                            if (controller.signal.aborted || isGenerationCanceled(error)) return null;
                            const rawError = generationErrorMessage(error);
                            const preserved = streamed.trim().length > 0 ? streamed : "";
                            const errorDetails = preserved ? `${rawError}（已保留已接收的部分草稿，可点击重试或双击继续编辑）` : rawError;
                            setGenerationNodes((prev) => prev.map((node) => (node.id === rootId ? { ...node, metadata: { ...node.metadata, ...(preserved && node.metadata?.primaryTextId === textId ? { content: preserved } : {}), texts: node.metadata?.texts?.map((item) => (item.id === textId ? { ...item, content: preserved || item.content, status: NODE_STATUS_ERROR, errorDetails } : item)) } } : node)));
                            return { id: textId, status: NODE_STATUS_ERROR, content: preserved, errorDetails } satisfies CanvasNodeText;
                        }
                    }),
                );
                controller.signal.throwIfAborted();
                const completedTexts = results.flatMap((item) => (item?.status === NODE_STATUS_SUCCESS ? [item] : []));
                const partialDrafts = results.flatMap((item) => (item?.status === NODE_STATUS_ERROR && item.content ? [item] : []));
                const failedTexts = results.filter((item) => item?.status === NODE_STATUS_ERROR);
                const firstText = completedTexts[0];
                if (completedTexts.length <= 1) setExpandedBatchNodeIds((current) => new Set([...current].filter((id) => id !== rootId)));
                const firstFailure = failedTexts[0]?.errorDetails || "生成失败";
                if (failedTexts.length) toast.error(firstText ? "部分文本生成失败 · " + firstFailure : firstFailure, workbenchMessageOptions.error);
                setGenerationNodes((prev) =>
                    prev.map((node) => {
                        if (node.id === rootId) {
                            const primaryText = completedTexts.find((text) => text.id === node.metadata?.primaryTextId) || firstText || partialDrafts[0];
                            if (primaryText && completedTexts.length > 0) resultAccepted = true;
                            return {
                                ...node,
                                metadata: {
                                    ...node.metadata,
                                    // 流意外断连时严禁清空已流式接收的半结构化草稿！
                                    content: primaryText?.content || node.metadata?.content || "",
                                    texts: node.metadata?.texts,
                                    primaryTextId: primaryText?.id ?? node.metadata?.primaryTextId,
                                    status: completedTexts.length > 0 ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR,
                                    errorDetails: completedTexts.length > 0 ? undefined : firstFailure,
                                },
                            };
                        }
                        return node;
                    }),
                );
                if (!firstText) throw new ModelExecutionError("MODEL_FAILED", firstFailure);
            } catch (error) {
                if (webVideoSubmissionId) {
                    releaseWebSubmission(rootId, webVideoSubmissionId, error);
                    throw error;
                }
                if (resultAccepted || controller.signal.aborted || isGenerationCanceled(error)) throw error;
                const errorDetails = generationErrorMessage(error);
                setGenerationNodes((prev) => prev.map((node) => node.id === rootId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_ERROR, errorDetails } } : node));
                throw error;
            } finally {
                if (rootId !== nodeId) finishGenerationRequest(rootId, controller);
                if (finishGenerationRequest(nodeId, controller)) setRunningNodeId((current) => current === nodeId ? null : current);
            }
        },
        [applyImageResult, ask, capturePanel, completeAudioNodeTask, completeVideoNodeTask, effectiveConfig, finishGenerationRequest, isAiConfigReady, openConfigDialog, startGenerationRequest],
    );

    const handleRetryNode = useCallback(
        async (node: CanvasNodeData, commandContext: CommandContext, imageId?: string) => {
            const commitCanvas = (ops: CanvasDocumentOp[]) => commitHostTransaction(commandContext.canvas!, ops);
            if (node.type === CanvasNodeType.Audio && node.metadata?.googleMusic) throw new PluginError("CANVAS_MUSIC_MANUAL");
            if (!models.tasks && missingOrder(node) && !node.metadata?.webVideoTask) return recovery.find(node);
            const retryTarget = resolveNodeRetryTarget(projectId, node, imageId, Boolean(models.tasks));
            if (retryTarget.kind === "tasks") {
                if (generationRequestsRef.current.has(node.id)) throw new PluginError("PLUGIN_INACTIVE");
                // 重试/恢复监听绑定项目会话级 session.signal，防止悬浮工具条或按钮卸载时误掐死在途监听！
                const controller = startGenerationRequest(node.id, retryTarget.bindings[0].sourceId, node.id, new AbortController(), session.signal);
                try {
                    const restored = await task.restore({ ...node, metadata: { ...node.metadata, tasks: retryTarget.bindings } }, controller, true);
                    controller.signal.throwIfAborted();
                    if (!restored) throw new PluginError("PLUGIN_OPERATION_FAILED");
                } finally { finishGenerationRequest(node.id, controller); }
                return;
            }
            if (retryTarget.kind === "video") {
                await pollVideoNodeTask(node, false, session.signal);
                return;
            }
            assertCanSubmit(session, node.id);
            if (node.type === CanvasNodeType.Text && !imageId && (node.metadata?.textCount || 1) > 1) {
                await handleGenerateNode(node.id, "text", node.metadata?.composerContent ?? node.metadata?.prompt ?? "", commandContext);
                return;
            }
            const savedImageMetadata = node.type === CanvasNodeType.Image ? node.metadata : undefined;
            const hasSavedImageMetadata = Boolean(savedImageMetadata?.generationType);
            const generationConfig =
                hasSavedImageMetadata && savedImageMetadata
                    ? {
                          ...effectiveConfig,
                          model: savedImageMetadata.model || effectiveConfig.imageModel || effectiveConfig.model,
                          quality: savedImageMetadata.quality || effectiveConfig.quality,
                          size: savedImageMetadata.size || effectiveConfig.size,
                          background: savedImageMetadata.background ?? effectiveConfig.background,
                          count: "1",
                      }
                    : { ...buildGenerationConfig(effectiveConfig, node, node.type === CanvasNodeType.Text ? "text" : node.type === CanvasNodeType.Video ? "video" : node.type === CanvasNodeType.Audio ? "audio" : "image"), count: "1" };
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true, "builtin:channels", generationConfig.model);
                throw new ModelExecutionError("MODEL_CONFIG_MISSING");
            }

            const rawComposer = node.metadata?.composerContent ?? node.metadata?.prompt ?? "";
            const boundRetryComposer = hasSavedImageMetadata || (node.type === CanvasNodeType.Video && node.metadata?.videoPromptPolicy === "saved") ? rawComposer : bindMentions(rawComposer, buildNodeMentionReferences(node, nodesRef.current, connectionsRef.current, projectScope));
            const retryVideo = node.type === CanvasNodeType.Video ? videoContext(node, nodesRef.current, connectionsRef.current, boundRetryComposer, "execute", projectScope) : undefined;
            if (retryVideo) {
                const plan = videoRequestPlan(generationConfig, retryVideo.prompt, retryVideo.referenceImages, retryVideo.referenceVideos, retryVideo.referenceAudios);
                const errors = [...retryVideo.errors, ...plan.errors];
                if (node.metadata?.references?.length && !retryVideo.rows.some(r => r.kind !== "text" && r.included))
                    errors.push("原单有参考素材，重试前请恢复连线或在提交预览选择「上次素材」。");
                if (errors.length) throw new ModelExecutionError("MODEL_FAILED", errors.join(" "));
            }
            const context = hasSavedImageMetadata ? null : retryVideo ?? buildNodeGenerationContext(node.id, nodesRef.current, connectionsRef.current, boundRetryComposer, projectScope);
            const prompt = savedImageMetadata?.prompt || context?.prompt || "";
            if (!prompt) {
                toast.warning("找不到提示词，无法重试", workbenchMessageOptions.warning);
                throw new PluginError("PLUGIN_OPERATION_FAILED");
            }
            const generationType = savedImageMetadata?.generationType;
            const useReferenceImages = generationType ? generationType === "edit" : Boolean(context?.referenceImages.length);
            const sourceResource = useReferenceImages && !hasSavedImageMetadata ? readNodeResource(node, "execute", projectScope) : null;
            const hasVideo = !!context?.referenceVideos.length;
            const saved = node.metadata?.references && hasSavedImageMetadata ? resolveMetadataReferences(node.metadata.references) : undefined;
            const retryImages = saved?.images ?? (useReferenceImages ? (context?.referenceImages.length ? context.referenceImages : sourceNodeReferenceImages(node, projectScope)) : []);
            if (hasSavedImageMetadata && useReferenceImages && !saved?.images.length) throw new Error("参考图片已丢失，无法继续重试");
            const production = node.type === "image" || node.type === "video"
                ? await checkProduction(session, { node, prompt, composer: boundRetryComposer, config: generationConfig,
                    images: retryImages, videos: context?.referenceVideos, audios: context?.referenceAudios, signal: commandContext.signal,
                    saved: hasSavedImageMetadata, slot: imageId }, ask)
                : null;
            if (production === undefined) return;
            const payment = retryVideo ? await preparePayment(session, node.id, commandContext.signal,
                generationConfig, prompt, retryImages, saved?.videos ?? context?.referenceVideos, saved?.audios ?? context?.referenceAudios) : undefined;
            if (payment === false) return;
            if (!payment) await checkGenerationBalance(session, node, generationConfig, node.type === CanvasNodeType.Video && hasVideo, commandContext.signal,
                retryVideo ? planSpec(videoRequestPlan(generationConfig, prompt, retryImages, context?.referenceVideos, context?.referenceAudios)) : undefined);
            commandContext.signal.throwIfAborted();
            assertCanSubmit(session, node.id);
            production?.guard();
            setRunningNodeId(node.id);
            const webVideoSubmissionId = node.type === CanvasNodeType.Video && !models.tasks ? crypto.randomUUID() : undefined;
            const controller = startGenerationRequest(node.id, node.id, node.id, new AbortController(), AbortSignal.any([session.signal, ...(context ? [context.signal] : []), ...(sourceResource ? [sourceResource.signal] : [])]));
            if (node.type !== CanvasNodeType.Text && node.type !== CanvasNodeType.Audio && node.type !== CanvasNodeType.Video) {
                generationRequestsRef.current.get(node.id)!.mediaTarget = { revision: session.getSnapshot().revision, type: node.type, originType: node.type, slotId: imageId };
            }

            let resultAccepted = false;
            try {
                commitCanvas([{ type: "update_node", id: node.id, metadata: { ...production?.metadata, generationSubmittedAt: Date.now(), status: NODE_STATUS_LOADING, errorDetails: undefined, webVideoSubmissionId, ...(webVideoSubmissionId && { lastVideoCheckId: webVideoSubmissionId }), images: node.metadata?.images?.map((image) => image.id === imageId ? { ...image, status: NODE_STATUS_LOADING, errorDetails: undefined } : image) } }]);
                controller.signal.throwIfAborted();
                if (node.type === CanvasNodeType.Text) {
                    if (!context) throw new PluginError("PLUGIN_OPERATION_FAILED");
                    const options = task.options(node.id, node.id, controller.signal);
                    let streamed = "";
                    try {
                        const answer = await requestImageQuestion(
                            generationConfig,
                            buildNodeResponseMessages({ ...context, prompt }),
                            (text) => {
                                if (controller.signal.aborted || options.taskId && !task.canApply(options.taskId, node.id, controller.signal)) return;
                                streamed = text;
                                setGenerationNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, type: CanvasNodeType.Text, metadata: { ...item.metadata, content: text, status: NODE_STATUS_LOADING } } : item)));
                            },
                            options,
                        );
                        applyResult(node.id, "text", controller.signal, (prev) => prev.map((item) => (item.id === node.id ? { ...item, type: CanvasNodeType.Text, metadata: { ...item.metadata, content: answer || streamed, prompt, status: NODE_STATUS_SUCCESS, errorDetails: undefined } } : item)), options.taskId);
                        return;
                    } catch (textError) {
                        if (!controller.signal.aborted && !isGenerationCanceled(textError) && streamed.trim().length > 0) {
                            const detail = `${generationErrorMessage(textError)}（已保留已接收的部分草稿，可点击重试或双击继续编辑）`;
                            resultAccepted = true;
                            setGenerationNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, type: CanvasNodeType.Text, metadata: { ...item.metadata, content: streamed, prompt, status: NODE_STATUS_ERROR, errorDetails: detail } } : item)));
                        }
                        throw textError;
                    }
                }
                if (node.type === CanvasNodeType.Video) {
                    await completeVideoNodeTask(node.id, webVideoSubmissionId, generationConfig, prompt, retryImages, controller.signal, () => { resultAccepted = true; }, {
                        size: generationConfig.size,
                        seconds: generationConfig.videoSeconds,
                        vquality: generationConfig.vquality,
                        generateAudio: generationConfig.videoGenerateAudio,
                        watermark: generationConfig.videoWatermark,
                        videoMode: generationConfig.videoMode,
                        references: context ? generationReferences(context) : undefined, prompt, composerContent: boundRetryComposer,
                    }, saved?.videos ?? context?.referenceVideos ?? [], saved?.audios ?? context?.referenceAudios ?? [], payment);
                    if (resultAccepted) void production?.record().catch(() => {});
                    return;
                }
                if (node.type === CanvasNodeType.Audio) {
                    await completeAudioNodeTask(node.id, node.id, generationConfig, prompt, controller.signal, () => { resultAccepted = true; });
                    return;
                }

                const options = task.options(node.id, node.id, controller.signal, imageId);
                const image = useReferenceImages
                    ? await requestEdit(generationConfig, prompt, retryImages, options).then((items) => items[0])
                    : await requestGeneration(generationConfig, prompt, options).then((items) => items[0]);
                const applied = await applyImageResult({ nodeId: node.id, signal: controller.signal, taskId: options.taskId }, image.dataUrl, (prev, uploadedImage) => {
                    const imageConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
                    const retryImage: CanvasNodeImage = {
                        id: imageId || node.metadata?.primaryImageId || nanoid(),
                        status: NODE_STATUS_SUCCESS,
                        content: uploadedImage.url ?? "",
                        storageKey: uploadedImage.storageKey,
                        naturalWidth: uploadedImage.width,
                        naturalHeight: uploadedImage.height,
                        bytes: uploadedImage.bytes,
                        mimeType: uploadedImage.mimeType,
                    };
                    const generationMetadata = savedImageMetadata?.generationType
                        ? {
                              generationType: savedImageMetadata.generationType,
                              model: generationConfig.model,
                              size: generationConfig.size,
                              quality: generationConfig.quality,
                              ...(generationConfig.background ? { background: generationConfig.background } : {}),
                              count: savedImageMetadata.count || 1,
                              references: savedImageMetadata.references,
                          }
                        : buildImageGenerationMetadata(useReferenceImages ? "edit" : "generation", generationConfig, 1, retryImages);
                    return prev.map((item) => {
                        if (item.id !== node.id || imageId && !item.metadata?.images?.some((image) => image.id === imageId)) return item;
                        const makePrimary = !imageId || item.metadata?.primaryImageId === imageId || !(item.metadata?.storageKey || item.metadata?.content);
                        const edge = imageId ? Math.max(item.width, item.height) : 0;
                        const imageSize = imageId && item.metadata?.freeResize ? { width: item.width, height: item.height } : imageId ? fitNodeSize(uploadedImage.width, uploadedImage.height, edge, edge) : fitNodeSize(uploadedImage.width, uploadedImage.height, imageConfig.width, imageConfig.height);
                        return {
                            ...item,
                            type: CanvasNodeType.Image,
                            ...(makePrimary ? { width: imageSize.width, height: imageSize.height, ...(imageId ? { position: { x: item.position.x + item.width / 2 - imageSize.width / 2, y: item.position.y + item.height / 2 - imageSize.height / 2 } } : {}) } : {}),
                            metadata: {
                                ...item.metadata,
                                ...(makePrimary ? imageMetadata(uploadedImage) : { status: NODE_STATUS_SUCCESS }),
                                images: item.metadata?.images?.map((current) => (current.id === retryImage.id ? retryImage : current)),
                                primaryImageId: makePrimary ? retryImage.id : item.metadata?.primaryImageId,
                                prompt,
                                ...generationMetadata,
                            },
                        };
                    });
                }, () => { resultAccepted = true; });
                if (!applied) throw new PluginError("PLUGIN_INACTIVE");
                void production?.record().catch(() => {});
            } catch (error) {
                if (webVideoSubmissionId) {
                    releaseWebSubmission(node.id, webVideoSubmissionId, error);
                    throw error;
                }
                if (resultAccepted || controller.signal.aborted || isGenerationCanceled(error)) throw error;
                const errorDetails = generationErrorMessage(error);
                setGenerationNodes((prev) =>
                    prev.map((item) =>
                        item.id === node.id
                            ? {
                                  ...item,
                                  metadata: {
                                      ...item.metadata,
                                      status: item.metadata?.storageKey || item.metadata?.content ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR,
                                      errorDetails: item.metadata?.storageKey || item.metadata?.content ? undefined : errorDetails,
                                      images: item.metadata?.images?.map((image) => (image.id === imageId ? { ...image, status: NODE_STATUS_ERROR, errorDetails } : image)),
                                  },
                              }
                            : item,
                    ),
                );
                throw error;
            } finally {
                if (finishGenerationRequest(node.id, controller)) setRunningNodeId((current) => current === node.id ? null : current);
            }
        },
        [applyImageResult, ask, completeAudioNodeTask, completeVideoNodeTask, effectiveConfig, finishGenerationRequest, handleGenerateNode, isAiConfigReady, openConfigDialog, pollVideoNodeTask, startGenerationRequest],
    );


    const generateImageFromTextNode = useCallback(
        (node: CanvasNodeData, context: CommandContext) => {
            const prompt = readNodeResource(node, "execute", context.scope)?.text;
            if (!prompt) {
                toast.warning("文本节点为空，无法生图", workbenchMessageOptions.warning);
                throw new PluginError("PLUGIN_OPERATION_FAILED");
            }
            const imageNode = createCanvasNode(CanvasNodeType.Image, {
                x: node.position.x + node.width + 96 + getNodeSpec(CanvasNodeType.Image).width / 2,
                y: node.position.y + node.height / 2,
            });
            const snapshot = commitHostTransaction(context.canvas!, [
                { type: "add_node", node: imageNode },
                { type: "connect_nodes", connection: { id: nanoid(), fromNodeId: node.id, toNodeId: imageNode.id } },
            ], { selection: { nodeIds: [imageNode.id], connectionId: null } });
            setDialogNodeId(imageNode.id);
            return snapshot;
        },
        [setDialogNodeId],
    );

    const saveNodeAsset = useCallback(
        async (node: CanvasNodeData, context: CommandContext) => {
            const resource = readNodeResource(node, "execute", context.scope);
            if (resource?.kind === "text") {
                const content = resource.text;
                if (!content) throw new PluginError("PLUGIN_OPERATION_FAILED");
                addAsset({ kind: "text", title: node.metadata?.prompt?.slice(0, 24) || "画布文本", coverUrl: "", source: "Canvas", data: { content }, metadata: { source: "canvas", nodeId: node.id } });
                toast.success("已加入我的资产", workbenchMessageOptions.success);
                return;
            }
            if (resource?.kind === "video") {
                if (!(resource.storageKey || resource.url)) throw new PluginError("PLUGIN_OPERATION_FAILED");
                addAsset({
                    kind: "video",
                    title: node.metadata?.prompt?.slice(0, 24) || "画布视频",
                    coverUrl: "",
                    source: "Canvas",
                    data: { url: resource.url, storageKey: resource.storageKey, width: node.width, height: node.height, bytes: node.metadata?.bytes || 0, mimeType: node.metadata?.mimeType || "video/mp4" },
                    metadata: { source: "canvas", nodeId: node.id, prompt: node.metadata?.prompt },
                });
                toast.success("已加入我的资产", workbenchMessageOptions.success);
                return;
            }
            if (resource?.kind !== "image" || !(resource.storageKey || resource.url)) throw new PluginError("PLUGIN_OPERATION_FAILED");
            addAsset({
                kind: "image",
                title: node.metadata?.prompt?.slice(0, 24) || "画布图片",
                coverUrl: "",
                source: "Canvas",
                data: {
                    dataUrl: resource.url,
                    storageKey: resource.storageKey,
                    width: node.metadata?.naturalWidth || node.width,
                    height: node.metadata?.naturalHeight || node.height,
                    bytes: node.metadata?.bytes || (resource.url ? getDataUrlByteSize(resource.url) : 0),
                    mimeType: node.metadata?.mimeType || "image/png",
                },
                metadata: { source: "canvas", nodeId: node.id, prompt: node.metadata?.prompt },
            });
            toast.success("已加入我的资产", workbenchMessageOptions.success);
        },
        [addAsset],
    );

    const handlers = useRef({ handleGenerateNode, handleRetryNode, generateImageFromTextNode, saveNodeAsset, stopGenerationByRunningId, pollVideoNodeTask, syncTasksNow, effectiveConfig });
    useLayoutEffect(() => { handlers.current = { handleGenerateNode, handleRetryNode, generateImageFromTextNode, saveNodeAsset, stopGenerationByRunningId, pollVideoNodeTask, syncTasksNow, effectiveConfig }; });
    useLayoutEffect(() => {
        const getNode = (nodeId: string, context: CommandContext) => {
            context.signal.throwIfAborted();
            if (session.signal.aborted || context.canvas?.projectId !== session.projectId) throw new PluginError("PLUGIN_PROJECT_CHANGED");
            const node = session.getSnapshot().nodes.find((node) => node.id === nodeId);
            if (!node) throw new PluginError("PLUGIN_NOT_FOUND");
            return node;
        };
        const contributions: PluginCommand<any, any>[] = [
            { command: nodeGenerate, title: "生成节点内容", enabled: ({ nodeId }, context) => getNode(nodeId, context).type !== CanvasNodeType.Group, run: async ({ nodeId, mode, prompt }, context) => {
                getNode(nodeId, context);
                await exclusiveGeneration(session, nodeId, () => handlers.current.handleGenerateNode(nodeId, mode, prompt, context));
                return session.getSnapshot();
            } },
            { command: nodeRetry, title: "重试节点生成", enabled: ({ nodeId, slotId }, context) => {
                const node = getNode(nodeId, context);
                return node.type !== CanvasNodeType.Group && !generationRequestsRef.current.has(nodeId) && (slotId === undefined || Boolean(node.metadata?.images?.some((image) => image.id === slotId)));
            }, run: async ({ nodeId, slotId }, context) => {
                await exclusiveGeneration(session, nodeId, () => handlers.current.handleRetryNode(getNode(nodeId, context), context, slotId));
                return session.getSnapshot();
            } },
            { command: nodeStop, title: "停止节点生成", enabled: ({ nodeId }) => [...generationRequestsRef.current.values()].some((request) => !request.controller.signal.aborted && [request.targetNodeId, request.originNodeId, request.runningNodeId].includes(nodeId)), run: async ({ nodeId, confirm }, context) => {
                getNode(nodeId, context);
                if (confirm) await confirmNodeStop(presentStop, context.signal, generationRequestsRef.current, nodeId, (original) => handlers.current.stopGenerationByRunningId(nodeId, original));
                else await handlers.current.stopGenerationByRunningId(nodeId);
            } },
            { command: nodeOpenPanel, title: "打开节点面板", run: ({ nodeId }, context) => { getNode(nodeId, context); setDialogNodeId(nodeId); } },
            { command: nodeSetTextContent, title: "编辑文本内容", enabled: ({ nodeId }, context) => getNode(nodeId, context).type === CanvasNodeType.Text, run: ({ nodeId, content }, context) => {
                assertUnlocked(session, nodeId);
                return setTextNodeContent(getNode(nodeId, context), content, (ops) => commitHostTransaction(context.canvas!, ops), generationRequestsRef.current);
            } },
        ];
        const disposers = contributions.map((value) => builtinPlugin.extensions.contribute(commands, { id: value.command.id, value: {
            ...value, enabled: (input, context) => context.canvas?.projectId === session.projectId && !session.signal.aborted && session.getSnapshot().nodes.some((node) => node.id === input.nodeId) && (value.enabled?.(input, context) ?? true),
        } }));
        disposers.push(bindHostActions(session, {
            ...createImageEditCommands({ session, getConfig: () => handlers.current.effectiveConfig, startGenerationRequest, finishGenerationRequest, task, applyImageResult, setRunningNodeId }),
            nodeCreateImageFromText: ({ nodeId }, context) => handlers.current.generateImageFromTextNode(getNode(nodeId, context), context),
            nodeSaveAsset: ({ nodeId }, context) => handlers.current.saveNodeAsset(getNode(nodeId, context), context),
            nodeSelectReferences: ({ nodeId }, context) => {
                getNode(nodeId, context);
                context.canvas!.setSelection({ nodeIds: [nodeId], connectionId: null });
                setReferencePickerNodeId(nodeId);
                setDialogNodeId(null);
            },
            nodeTogglePanel: ({ nodeId }, context) => { getNode(nodeId, context); setDialogNodeId((current) => current === nodeId ? null : nodeId); },
            canvasSyncTasks: (input) => handlers.current.syncTasksNow(input || undefined),
        }));
        return () => { for (const dispose of disposers) dispose(); };
    }, [session, setDialogNodeId, setReferencePickerNodeId, presentStop]);

    const isGenerating = useCallback((nodeId: string) => runningNodeId === nodeId || Boolean(generationRequestsRef.current.get(nodeId) && !generationRequestsRef.current.get(nodeId)!.controller.signal.aborted), [runningNodeId]);
    const recoverOrderOnly = useCallback(async (nodeId: string) => {
        session.signal.throwIfAborted();
        const snapshot = session.getSnapshot();
        const node = snapshot.nodes.find(n => n.id === nodeId);
        if (!node || snapshot.projectId !== projectId) throw new PluginError("PLUGIN_PROJECT_CHANGED");
        if (generationRequestsRef.current.has(nodeId)) return;
        const binding = node.metadata?.webVideoTask;
        if (binding && !models.tasks && isWebVideoTaskOwner(projectId, node, binding))
            return pollVideoNodeTask(node, false, session.signal);
        if (!models.tasks && !binding && missingOrder(node)) return recovery.find(node);
        if (models.tasks && node.metadata?.tasks?.some(t => isCanvasTaskBinding(projectId, node, t)))
            return syncTasksNow({ nodeId });
        toast.warning("没有可核对的原单凭证，请先确认订单状态。", workbenchMessageOptions.warning);
    }, [session, projectId, pollVideoNodeTask, recovery.find, syncTasksNow]);
    return { productionDialog, recoverOrderOnly, recoveryDialog: recovery.dialog, stopConfirmation: stopConfirmations[0], runningNodeId, setRunningNodeId, isGenerating, startGenerationRequest, finishGenerationRequest, generationRequestsRef, setGenerationNodes, applyImageResult, task, syncTasksNow };
}
