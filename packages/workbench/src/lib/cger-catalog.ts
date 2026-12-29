import type { ChannelModel, ModelGroup } from "@infinite-canvas/shared/channels";
import type { VideoPrices } from "@infinite-canvas/shared/channels";
import { summarizeVideo } from "./canvas/video-price";
import { cgerBase } from "./model-utils";

export const categories = ["视频 · 按条", "视频 · 按秒", "图片 · 按张", "文本 · 按用量", "音频", "其他模型"];
export type CatalogLabel = NonNullable<ChannelModel["catalog"]>;

type ApiModel = {
    id: string; kind: ChannelModel["capability"];
    pricing: Partial<VideoPrices> & { currency: string; call_disabled: boolean; groups: { specifications: { id: string; prices: { meter: string; amount: string; reference_video_multiplier?: number; reference_video_step?: string }[] }[] }[] };
    display_specs?: string[];
    risk?: { total?: number; failed?: number; failure_pct?: number; days?: number };
    canvas_check?: { max_prompt_chars?: number; max_prompt_bytes?: number; media_cap?: number; fidelity_version?: number; image_required?: boolean };
    canvas?: { seconds?: number[]; resolutions: string[]; default_seconds?: number; ratios: string[]; media: Record<string, number> };
};

export function isCatalogEndpoint(base: string) {
    return typeof location !== "undefined" && location.protocol === "file:" && [cgerBase, new URL(cgerBase).origin].includes(base.trim().replace(/\/+$/, ""));
}

function label(item: ApiModel): CatalogLabel {
    const { duration_units, video_reference_units, rate_bands, video_reference_bands, preview } = item.pricing;
    const videoPrices = item.kind === "video" && duration_units && rate_bands
        ? { duration_units, video_reference_units, rate_bands, video_reference_bands, preview } : undefined;
    const specs = item.pricing.groups[0].specifications;
    const meter = item.kind === "video" ? (specs.every(s => s.prices.some(p => p.meter === "videos")) ? "videos" : "seconds") : item.kind === "image" ? "image_count" : item.kind === "text" ? "p" : "audio";
    const bucket = ["videos", "seconds", "image_count", "p", "audio"].indexOf(meter);
    const amounts = specs.map(s => Number(s.prices.find(p => p.meter === meter)?.amount));
    const price = videoPrices ? 0 : Math.min(...amounts);
    if (!Number.isFinite(price) || price < 0 || item.pricing.currency !== "CNY") throw new Error("invalid price");
    const unit = ["条", "秒", "张", "百万输入 token", "次"][bucket];
    const variable = Math.max(...amounts) !== price;
    const fee = "¥" + price + "/" + unit + (variable ? " 起" : "");
    const risk = item.risk;
    const warning = risk ? (risk.total && risk.failed !== undefined && risk.days === 7 ?
        "低价风险 · 近 7 天 " + risk.total + " 单失败 " + risk.failed + " 单" : "低价风险 · 暂无有效样本") : undefined;
    const video = item.canvas;
    const resolutions = item.kind === "video" ? video?.resolutions || specs.map(s => s.id) : undefined;
    const seconds = video?.seconds;
    const range = seconds?.length ? (seconds.length === seconds[seconds.length - 1] - seconds[0] + 1 ? seconds[0] + "–" + seconds[seconds.length - 1] : seconds.join("/")) + " 秒" : "";
    const facts = item.display_specs?.filter(t => typeof t === "string" && t.length > 0);
    const summary = [resolutions?.join(" / "), ...(facts?.length ? facts : [range, video && Object.keys(video.media).length === 0 ? "仅文生视频" : ""])].filter(Boolean).join(" · ");
    const prices = Object.fromEntries(specs.map((s, i) => [s.id, amounts[i]]));
    const referenceVideo: NonNullable<CatalogLabel["referenceVideo"]> = {};
    for (const spec of specs) {
        const rate = spec.prices.find(p => p.meter === meter);
        const multiplier = Number(rate?.reference_video_multiplier);
        const step = Number(rate?.reference_video_step);
        if (Number.isFinite(multiplier) && multiplier > 0 && Number.isFinite(step) && step > 0)
            referenceVideo[spec.id.toLowerCase()] = { multiplier, step };
    }
    const pricing = videoPrices ? { ...summarizeVideo(videoPrices), videoPrices } : { bucket, price, fee, prices };
    return { ...pricing, referenceVideo: Object.keys(referenceVideo).length ? referenceVideo : undefined, summary, warning, seconds, resolutions, media: video?.media,
        maxPromptChars: item.canvas_check?.max_prompt_chars, maxPromptBytes: item.canvas_check?.max_prompt_bytes,
        mediaCap: item.canvas_check?.media_cap, fidelity: item.canvas_check?.fidelity_version === 1, needsImage: item.canvas_check?.image_required, ratios: video?.ratios, defaultSeconds: video?.default_seconds };
}

export function mergeCatalog(group: ModelGroup, data: ApiModel[]) {
    const previous = new Map(group.models.map(m => [m.name, m]));
    const incoming: ChannelModel[] = [];
    const seen = new Set<string>();
    for (const item of data) {
        if (!item || typeof item.id !== "string" || !/^[\w.-]{1,160}$/.test(item.id) || seen.has(item.id) ||
            !["video","image","text","audio"].includes(item.kind) || typeof item.pricing?.call_disabled !== "boolean") throw new Error("invalid catalog");
        seen.add(item.id);
        if (item.pricing.call_disabled) continue;
        const old = previous.get(item.id);
        previous.delete(item.id);
        const scriptId = old?.scriptId && !old.scriptId.startsWith("cger-") && old.capability === item.kind ? old.scriptId : "cger-" + item.kind;
        incoming.push({ ...old, name: item.id, capability: item.kind, scriptId, catalog: label(item), unavailable: false });
    }
    incoming.sort((a,b) => a.catalog!.bucket - b.catalog!.bucket || a.catalog!.price - b.catalog!.price || a.name.localeCompare(b.name));
    // Retain earlier bindings for polling existing jobs. Hidden entries cannot start new jobs.
    return [...incoming, ...Array.from(previous.values(), model => ({ ...model, unavailable: true }))];
}

export async function readCatalog(group: ModelGroup, signal: AbortSignal, previous?: string): Promise<{ models: ChannelModel[]; tag?: string }> {
    // A saved third-party address must never be used for this automatic authenticated request.
    const suffix = previous ? "?catalog_tag=" + encodeURIComponent(previous) : "";
    const response = await fetch(cgerBase + "/models" + suffix, {
        method: "GET", headers: { Authorization: "Bearer " + group.apiKey.trim() },
        cache: "no-store", credentials: "omit", redirect: "error", signal,
    });
    if (previous && response.status === 404) return readCatalog(group, signal);
    if (!response.ok) {
        const hint = response.status === 401 ? "密钥无效、过期或已停用" : response.status === 403 ? "未授权，请检查 IP 限制" : "目录查询失败";
        throw new Error("HTTP " + response.status + " · " + hint);
    }
    const body = await response.json();
    if (previous && body?.unchanged === true && body.catalog_tag === previous && !body.error) return { models: group.models, tag: previous };
    if (body?.object !== "list" || !Array.isArray(body.data) || body.error || body.has_more || body.success === false) throw new Error("invalid catalog");
    const tag = typeof body.catalog_tag === "string" && /^[0-9a-f]{64}$/.test(body.catalog_tag) ? body.catalog_tag : undefined;
    return { models:mergeCatalog(group, body.data), tag };
}
