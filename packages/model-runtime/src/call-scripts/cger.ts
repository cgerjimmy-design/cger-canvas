import { happyWan45, extendedVideo } from "@infinite-canvas/shared/cger-duration";
import type { CallScript } from "@infinite-canvas/shared/models";
import { createCallScriptSource } from "./template.js";

// Only the signed object URL leaves the browser. Storage credentials stay in the S3 client.
const references = String.raw`async function reference(source) {
    const link = await utils.toPublicUrl(source);
    const url = new URL(link);
    if (url.protocol !== "https:" || url.port || url.username || url.password) {
        throw new Error("SCRIPT_STORAGE_PUBLIC_URL_REQUIRED");
    }
    return link;
}`;
const submit = String.raw`const order = { headers: { "Idempotency-Key": crypto.randomUUID() } };`;

export const cgerScripts: CallScript[] = [
    {
        id: "cger-image", capability: "image", name: "CGER · 图片生成与编辑",
        description: "有参考图时直传自己的对象存储并发送 HTTPS 链接。兼容同步和异步图片接口。",
        source: createCallScriptSource("image", String.raw`const { model, prompt, images, options, utils } = params;
${references}
${submit}
const data = { model, prompt, n: options.count };
if (model === "g7-gpt-image-2.6" && options.count !== 1) throw new Error("g7-gpt-image-2.6 每次只生成 1 张。");
if (model === "gpt-image-2.6-sunburst-02" || model === "g7-gpt-image-2.6") {
    data.size = options.size || "1024x1024";
    data.response_format = "b64_json";
} else {
    const fixed = {
    "dg-gpt-image-2.6-sunburst-4k": "4K",
    "dg-image-2.5-flare": "1K",
    "dg-nano-banana-2.1-4k": "4K",
    "qz-gpt-image-2.5-flare": "1K"
};
    if (options.ratio && options.ratio !== "auto") data.ratio = options.ratio;
    data.resolution = fixed[model] || options.resolution || "1K";
}
if (images.length) {
    data.images = [];
    for (const source of images) data.images.push(await reference(source));
}
let state;
try {
    state = await utils.http.post(images.length ? "/images/edits" : "/images/generations", data, order);
} catch (error) {
    const received = error.response?.data;
    if (/^job_[a-f0-9]{32}$/i.test(received?.id) && (!received.model || received.model === model)) {
        state = received;
    } else if (["ERR_NETWORK","ETIMEDOUT","ECONNABORTED","ECONNRESET","EPIPE"].includes(error.code) || [408, 502, 503, 504, 520, 521, 522, 523, 524].includes(error.response?.status)) {
        // When a reply was lost, look up the existing image order by Idempotency-Key. Never resubmit automatically.
        try {
            state = await utils.http.get("/image-receipts", order);
        } catch (receiptError) {
            if (receiptError.response?.data?.status === "failed") throw receiptError;
            throw error;
        }
    } else {
        throw error;
    }
}
const id = state.id;
while (id && ["queued", "processing"].includes(state.status)) {
    if (state.review_required) throw new Error("CGER_REVIEW_REQUIRED");
    await utils.sleep((Number(state.poll_after) || 5) * 1000);
    try {
        state = await utils.http.get("/images/" + encodeURIComponent(id));
    } catch (error) {
        if (!["MODEL_BUSY", "MODEL_NETWORK", "MODEL_TIMEOUT", "MODEL_BAD_GATEWAY"].includes(error?.code)) throw error;
        // Keep the accepted order and wait for its next scheduled check.
    }
}
if (state.review_required) throw new Error("CGER_REVIEW_REQUIRED");
if (state.error || state.status === "failed") throw new Error("image request failed", { cause: { data: state } });
if (state.data?.length) {
    return state.fallback_url
        ? state.data.map(item => (item && typeof item === "object" && item.url && !item.fallback_url ? { ...item, fallback_url: state.fallback_url } : item))
        : state.data;
}
if (state.url) return [state.fallback_url ? { url: state.url, fallback_url: state.fallback_url } : { url: state.url }];
throw new Error("MODEL_RESULT_MISSING", { cause: { data: state } });`),
    },
    {
        id: "cger-text", capability: "text", name: "CGER · 文本",
        description: "文本节点使用非流式 Chat Completions，支持纯文字。",
        source: createCallScriptSource("text", String.raw`const { model, messages, images, videos, audios, utils } = params;
if (images.length || videos.length || audios.length) throw new Error("CGER_TEXT_ONLY");
${submit}
const data = {
    model, stream: false,
    messages: messages.map(({ role, content }) => ({
        role, content: typeof content === "string" ? content : content.map(part => {
            if (part.type !== "text") throw new Error("CGER_TEXT_ONLY");
            return part.text;
        }).join("\\n")
    })),
};
const result = await utils.http.post("/chat/completions", data, order);
const answer = result.choices?.[0]?.message?.content;
if (!answer && result.choices?.[0]?.finish_reason === "content_filter") throw new Error("MODEL_FAILED", { cause: { data: { message: "服务返回 content_filter，文本输出被内容过滤器拦截。" } } });
if (!answer || result.error) throw new Error("text request failed", { cause: { data: result } });
return answer;`),
    },
    {
        id: "cger-video", capability: "video", name: "CGER · 视频",
        description: "按连线顺序传图片、视频和音频链接。单一清晰度的模型按其固定规格提交。HappyWan 支持首尾帧。",
        source: createCallScriptSource("video", String.raw`const { model, prompt, images, videos, audios, options, taskId, utils } = params;
if (taskId) {
    const byReceipt = /^receipt:[0-9a-f-]{36}$/i.test(taskId);
    const state = byReceipt
        ? await utils.http.get("/video-receipts", { headers: { "Idempotency-Key": taskId.slice(8) } })
        : await utils.http.get("/videos/" + encodeURIComponent(taskId), { headers: { Accept: "application/json; cger-wait=2.5" } });
    if (state.model && state.model !== model) throw new Error("MODEL_TASK_CONFLICT");
    utils.videoCheck?.(byReceipt ? taskId.slice(8) : undefined, state.id || taskId, undefined, state.canvas_check);
    if (state.review_required) throw new Error("CGER_REVIEW_REQUIRED");
    if (state.status === "completed" && state.url) {
        return {
            status: "completed",
            result: state.fallback_url ? { url: state.url, fallbackUrl: state.fallback_url } : { url: state.url },
        };
    }
    if (["queued", "processing"].includes(state.status)) return { status: "pending" };
    if (["failed", "cancelled", "canceled"].includes(state.status)) return { ...state, status: "failed" };
    throw new Error("MODEL_TASK_PAUSED");
}
${references}
const check = options.fidelity;
if (check && (check.version !== 1 || model !== check.model || utils.sha256(prompt) !== check.promptSha ||
    JSON.stringify(check.counts) !== JSON.stringify([images.length, videos.length, audios.length]))) {
    throw new Error("视频正文、模型或素材数量与预览不符，已停止提交");
}
const order = { headers: { "Idempotency-Key": options.cgerSubmissionId || crypto.randomUUID() } };
const fixed = {
    "tm-seedance2.5-480p": "480p",
    "dg-happywan-flat-480p": "480p",
    "qz-seedance2.5-pro": "720p",
    "bd-seedance2.5": "720p",
    "do-seedance2.0-fast": "720p",
    "qz-seedance2.0-fast": "720p",
    "qz-magi2": "1080p",
    "minimax-h3-01": "768P",
    "nv-seedance2.0-mini": "720p",
    "nv-kling4.0-flash": "720p",
    "nv-seedance2.0-fast": "720p",
    "magi2-01": "1080p"
};
const data = {
    model, prompt, seconds: Number(options.seconds), ratio: options.ratio,
    resolution: check?.billing ? options.resolution : fixed[model] || options.resolution,
};
if (check?.billing) data.billing = check.billing;
const extended = check?.billing ? data.seconds <= 60 : model === "muse-video-60s" ? data.seconds === 60 : model === "pixverse-v7" ? data.seconds <= 60 :
    data.seconds <= 45 && ${JSON.stringify([...happyWan45, ...extendedVideo])}.includes(model);
if (data.seconds > 30 && (!Number.isInteger(data.seconds) || !extended)) {
    throw new Error("VIDEO_DURATION_OUT_OF_RANGE");
}
if (!check?.billing && model === "bd-seedance2.5" && data.seconds < 5 && (videos.length || audios.length || images.length > 9)) {
    throw new Error("CGER_BD_SECONDS");
}
const happywan = model === "happywan-01" || model === "nv-happywan";
const audioField = check?.billing ? check.audioField : happywan ? "audio" : undefined;
if (audioField && !["audio", "generate_audio"].includes(audioField)) throw new Error("MODEL_TASK_CONFLICT");
if (audioField) data[audioField] = options.generateAudio;
const asFrames = (check?.billing ? check.allowFrames === true : happywan) && options.mode === "frames" && !videos.length && !audios.length;
if (check && check.paramsSha !== utils.sha256(JSON.stringify([data.seconds, data.ratio, data.resolution.toLowerCase(),
    data[audioField] ?? null, asFrames && images.length > 0]))) throw new Error("视频参数与预览不符，已停止提交");
const slots = [];
async function uploadSlot(source) {
    const link = await reference(source);
    slots.push(link);
    return link;
}
if (asFrames) {
    if (images.length > 2) throw new Error("SCRIPT_VIDEO_REFERENCES_UNSUPPORTED");
    if (images[0]) data.start_image = await uploadSlot(images[0]);
    if (images[1]) data.end_image = await uploadSlot(images[1]);
} else {
    for (const [field, sources] of Object.entries({ images, videos, audios })) {
        if (!sources.length) continue;
        data[field] = [];
        for (const source of sources) data[field].push(await uploadSlot(source));
    }
}
let digest;
if (check) {
    const ordered = asFrames ? [data.start_image, data.end_image].filter(Boolean) :
        [...(data.images || []), ...(data.videos || []), ...(data.audios || [])];
    if (JSON.stringify(ordered) !== JSON.stringify(slots) || ordered.length !== images.length + videos.length + audios.length ||
        data.resolution.toLowerCase() !== options.resolution.toLowerCase()) throw new Error("视频素材或分辨率与预览不符，已停止提交");
    digest = utils.sha256(JSON.stringify([model, prompt, data.seconds, data.ratio, data.resolution.toLowerCase(),
        data.audio ?? null, data.images || [], data.videos || [], data.audios || [], data.start_image || null, data.end_image || null]));
    if (check.remote) data.canvas_check = { v: 1, sha256: digest, prompt_sha256: check.promptSha };
    utils.videoCheck?.(options.cgerSubmissionId, undefined, digest, check.remote ? undefined : "local");
}
let state;
try {
    state = await utils.http.post("/videos", data, order);
} catch (error) {
    const received = error.response?.data;
    if (/^job_[a-f0-9]{32}$/i.test(received?.id) && (!received.model || received.model === model)) return { id: received.id };
    // When a reply was lost, look up the existing order. Never resubmit automatically.
    if (!["ERR_NETWORK","ETIMEDOUT","ECONNABORTED","ECONNRESET","EPIPE"].includes(error.code) && ![408, 502, 503, 504, 520, 521, 522, 523, 524].includes(error.response?.status)) throw error;
    try { state = await utils.http.get("/video-receipts", order); }
    catch (receiptError) {
        if (receiptError.response?.data?.status === "failed") throw receiptError;
        if (options.cgerSubmissionId && (!receiptError.response || [408, 502, 503, 504, 520, 521, 522, 523, 524].includes(receiptError.response.status) || ["MODEL_BUSY","MODEL_NETWORK","MODEL_TIMEOUT","MODEL_BAD_GATEWAY"].includes(receiptError.code))) {
            return { id: "receipt:" + options.cgerSubmissionId };
        }
        throw new Error("CGER_REVIEW_REQUIRED");
    }
}
if (state?.model && state.model !== model) throw new Error("MODEL_TASK_CONFLICT");
if (check) utils.videoCheck?.(options.cgerSubmissionId, state?.id, digest, check.remote ? state?.canvas_check : "local");
if (state?.review_required || !state) {
    if (/^job_[a-f0-9]{32}$/i.test(state?.id)) return { id: state.id };
    if (options.cgerSubmissionId) return { id: "receipt:" + options.cgerSubmissionId };
    throw new Error("CGER_REVIEW_REQUIRED");
}
if (state.status === "completed" && state.url) {
    if (options.cgerSubmissionId && state.id) return { id: state.id };
    return state.fallback_url ? { url: state.url, fallbackUrl: state.fallback_url } : state.url;
}
if (state.status === "failed") throw new Error("MODEL_TASK_FAILED", { cause: { data: state } });
if (!state.id && options.cgerSubmissionId) return { id: "receipt:" + options.cgerSubmissionId };
if (!state.id) throw new Error("CGER_REVIEW_REQUIRED");
return { id: state.id };`),
    },
];
