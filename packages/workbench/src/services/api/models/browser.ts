import { network } from "@workbench/services/network/runtime";
import { executeModel } from "@infinite-canvas/model-runtime/execute";
import type { ModelCall } from "@infinite-canvas/shared/model-execution";
import { useCallScriptStore } from "@workbench/stores/use-call-script-store";
import { createBrowserScriptHost } from "../model-plugin";
import type { ModelAdapter, ModelRequestOptions } from "./types";
import { observeModels } from "./observe";
import { isTransientVideoQueryError, ModelExecutionError, modelErrorMessages, type ModelMediaInput } from "@infinite-canvas/shared/model-http";
import { builtinCallScripts } from "@infinite-canvas/model-runtime/call-scripts/builtin";
import { imageToDataUrl, readImageBlob } from "@workbench/services/image-storage";
import { readMediaBlob } from "@workbench/services/file-storage";

type ModelReference = { kind: "image"; media: ModelMediaInput } | { kind: "media"; media: ModelMediaInput; temporaryUrls: Map<string, Blob> };

async function readReferences(references: ModelReference[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    const results = await Promise.allSettled(references.map(async (reference) => {
        signal?.throwIfAborted();
        const { media } = reference;
        let url = media.url;
        if (media.storageKey) {
            if (reference.kind === "image") url = await imageToDataUrl(media, { signal });
            else {
                const blob = await readMediaBlob(media.storageKey, media.url, { signal });
                signal?.throwIfAborted();
                url = URL.createObjectURL(blob);
                reference.temporaryUrls.set(url, blob);
            }
        }
        signal?.throwIfAborted();
        if (!url) throw new ModelExecutionError("MODEL_REFERENCE_MISSING");
        return url;
    }));
    signal?.throwIfAborted();
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") {
        console.error("[models] read reference", failed.reason);
        throw new ModelExecutionError("MODEL_REFERENCE_MISSING");
    }
    return results.map((result) => (result as PromiseFulfilledResult<string>).value);
}

function browserRun(call: ModelCall, options?: ModelRequestOptions) {
    return { call, config: call, scripts: useCallScriptStore.getState(), signal: options?.signal, onUpstream: options?.onUpstream };
}

// Resolve the original file only when the CGER script requests that slot.
// Never turn a whole sequence of originals into simultaneous base64 strings.
export function lazyVideoInputs(images: ModelMediaInput[], videos: ModelMediaInput[], audios: ModelMediaInput[],
    host: ReturnType<typeof createBrowserScriptHost>, signal?: AbortSignal) {
    const upload = host.toPublicUrl;
    const slots: { token: string; image: boolean; media: ModelMediaInput }[] = [];
    const group = (type: string, list: ModelMediaInput[]) => list.map((media, i) => {
        const token = "canvas:" + type + ":" + i;
        slots.push({ token, image: type === "image", media });
        return token;
    });
    let index = 0;
    host.toPublicUrl = async token => {
        signal?.throwIfAborted();
        const slot = slots[index++];
        if (!slot || token !== slot.token) throw new ModelExecutionError("MODEL_REFERENCE_MISSING");
        const { storageKey, url } = slot.media;
        const source = storageKey ? await (slot.image ? readImageBlob : readMediaBlob)(storageKey, undefined, { signal }) : url;
        signal?.throwIfAborted();
        if (!source || (source instanceof Blob && !source.size)) throw new ModelExecutionError("MODEL_REFERENCE_MISSING");
        return upload(source);
    };
    return { images: group("image", images), videos: group("video", videos), audios: group("audio", audios) };
}

export function createBrowserModels(): ModelAdapter {
    return observeModels({
        async fetchText(config, protocol, url, init) {
            const target = network.url(url);
            try { return await fetch(target, init); }
            catch (error) {
                if (init?.signal?.aborted) throw error;
                throw new Error(target === url ? "TEXT_NETWORK_FAILED" : "TEXT_PROXY_FAILED", { cause: error });
            }
        },
        async generateImages({ call, images, ...request }, options) {
            return executeModel({ ...browserRun(call, options), ...request, action: "image", inputs: async (signal) => ({
                images: await readReferences(images.map((media) => ({ media, kind: "image" as const })), signal),
            }) }, createBrowserScriptHost(options?.signal));
        },
        async generateText({ call, messages }, { signal, onEvent }) {
            return executeModel({ ...browserRun(call, { signal }), action: "text", onDelta: (text) => onEvent({ type: "text", text }), inputs: async (signal) => {
                const images = await readReferences(messages.flatMap((message) => typeof message.content === "string" ? [] : message.content.flatMap((part) => part.type === "image_url" ? [{ media: part.image_url, kind: "image" as const }] : [])), signal);
                let index = 0;
                return { messages: messages.map((message) => typeof message.content === "string" ? message : { ...message, content: message.content.map((part) => part.type === "image_url" ? { ...part, image_url: { url: images[index++] } } : part) }) };
            } }, createBrowserScriptHost(signal));
        },
        async generateAudio({ call, ...request }, options) {
            return executeModel({ ...browserRun(call, options), ...request, action: "audio" }, createBrowserScriptHost(options?.signal));
        },
        async createVideoTask({ call, images, videos, audios, ...request }, options) {
            const temporaryUrls = new Map<string, Blob>();
            const host = createBrowserScriptHost(options?.signal);
            const lazy = call.scriptId === "cger-video" && request.options.fidelity &&
                builtinCallScripts.some(s => s.id === call.scriptId && s.source === call.script);
            if (options?.reservedVideo) {
                if (!lazy || !options.cgerSubmissionId) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
                host.reservedVideo = options.reservedVideo;
            }
            try {
                const submission = await executeModel({ ...browserRun(call, options), ...request, action: "video",
                    options: call.scriptId === "cger-video" && options?.cgerSubmissionId
                        ? { ...request.options, cgerSubmissionId: options.cgerSubmissionId } : request.options,
                    inputs: async (signal) => {
                    if (lazy) return lazyVideoInputs(images, videos ?? [], audios ?? [], host, signal);
                    const sources = await readReferences([
                        ...images.map((media) => ({ media, kind: "image" as const })),
                        ...(videos?.map((media) => ({ media, kind: "media" as const, temporaryUrls })) ?? []),
                        ...(audios?.map((media) => ({ media, kind: "media" as const, temporaryUrls })) ?? []),
                    ], signal);
                    const audioIndex = images.length + (videos?.length ?? 0);
                    return { images: sources.slice(0, images.length), videos: videos && sources.slice(images.length, audioIndex), audios: audios && sources.slice(audioIndex) };
                } }, host);
                if ("id" in submission) return submission;
                const inputBlob = submission.result.url && temporaryUrls.get(submission.result.url);
                return inputBlob ? { result: { blob: inputBlob } } : submission;
            } finally {
                for (const url of temporaryUrls.keys()) URL.revokeObjectURL(url);
            }
        },
        async queryVideoTask({ call, taskId }, options) {
            try {
                const state = await executeModel({ ...browserRun(call, options), action: "video-query", taskId }, createBrowserScriptHost(options?.signal));
                return state.status === "failed" ? { status: "failed", error: state.message ?? modelErrorMessages.MODEL_TASK_FAILED } : state;
            } catch (error) {
                options?.signal?.throwIfAborted();
                // 查单暂时失联时保留原单，避免把生成记成失败或反复请求余额。
                const transient = isTransientVideoQueryError(call.scriptId, error) ||
                    (error instanceof ModelExecutionError && ["MODEL_NETWORK", "MODEL_TIMEOUT", "MODEL_BAD_GATEWAY", "MODEL_BUSY", "MODEL_LIMITED"].includes(error.code));
                if (!options?.followVideo || !transient) throw error;
                return { status: "pending", interrupted: true };
            }
        },
    });
}

