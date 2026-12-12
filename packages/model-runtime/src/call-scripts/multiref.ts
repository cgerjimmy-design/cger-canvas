import { createVideoProtocolScript } from "./video-template.js";

export const multirefScripts = [createVideoProtocolScript(
    "multiref-video",
    "多参考视频 · 米粒兼容",
    "/v1",
    "POST {root}/videos · GET {root}/videos/{id}\n按连线顺序分别传 images、videos、audios。本地素材使用对象存储。HappyWan 支持首尾帧。",
    {},
    {
        query: String.raw`const endpoint = root + "/videos";
if (taskId) {
    const state = await utils.request({
        method: "get",
        url: endpoint + "/" + encodeURIComponent(taskId),
        headers,
    });
    if (state.status === "completed" && state.url) {
        return { status: "completed", result: { url: state.url } };
    }
    if (["queued", "pending", "in_progress", "running", "processing"].includes(state.status)) {
        return { status: "pending" };
    }
    return { status: "failed" };
}`,
        create: String.raw`const data = {
    model,
    prompt,
    seconds: Number(options.seconds),
    ratio: options.ratio,
};
const happywan = model === "nv-happywan";
const frames = happywan && options.mode === "frames" && !videos.length && !audios.length;
if (frames && images.length > 2) {
    throw new Error("SCRIPT_VIDEO_REFERENCES_UNSUPPORTED");
}
if (happywan) {
    data.resolution = options.resolution;
    data.audio = options.generateAudio;
}
if (frames) {
    if (images[0]) data.start_image = await utils.toPublicUrl(images[0]);
    if (images[1]) data.end_image = await utils.toPublicUrl(images[1]);
} else {
    for (const [field, sources] of Object.entries({ images, videos, audios })) {
        if (!sources.length) continue;
        data[field] = [];
        for (const source of sources) {
            data[field].push(await utils.toPublicUrl(source));
        }
    }
}
const created = await utils.request({
    method: "post",
    url: endpoint,
    headers,
    data,
});
if (created.status === "failed") {
    throw new Error("MODEL_TASK_FAILED");
}
if (created.status === "completed" && created.url) {
    return created.url;
}
return { id: created.id };`,
    },
)];
