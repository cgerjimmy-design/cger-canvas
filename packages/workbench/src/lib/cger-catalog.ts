import type { ChannelModel, ModelGroup, VideoLine } from "@infinite-canvas/shared/channels";
import type { VideoPrices } from "@infinite-canvas/shared/channels";
import { summarizeVideo } from "./canvas/video-price";
import { cgerBase } from "./model-utils";

export const categories = ["视频 · 按条", "视频 · 按秒", "图片 · 按张", "文本 · 按用量", "音频", "其他模型", "视频线路"];
export type CatalogLabel = NonNullable<ChannelModel["catalog"]>;

type ApiLine = {
    code: string; unit: VideoLine["unit"]; number: number; pricing: ApiModel["pricing"];
    canvas: NonNullable<ApiModel["canvas"]> & { default_resolution?: string };
    canvas_check: NonNullable<ApiModel["canvas_check"]>;
    constraints: VideoLine["constraints"];
    limits?: VideoLine["limits"]; stats?: VideoLine["stats"];
    prompt_rule?: { hint?: string; max_chars?: number; max_bytes?: number };
};
type ApiModel = {
    id: string; kind: ChannelModel["capability"];
    pricing: Partial<VideoPrices> & { lines?: ApiLine[]; currency: string; call_disabled: boolean; groups: { status: string; specifications: { id: string; condition: string; parameters: { resolution?: string }; prices: { unit: string; unit_quantity: number; meter: string; amount: string; reference_video_multiplier?: number; reference_video_step?: string }[] }[] }[] };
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

// A route's billing unit remains part of its price, not its position in the picker.
// Keep the first occurrence of each product in the price-sorted list, then bring
// all its lines together. A number is only meaningful within the same key group.
export function groupVideoLines<T>(rows: T[], get: (row: T) => CatalogLabel | undefined, scope: (row: T) => string = () => ""): T[] {
    const groups = new Map<string, T[]>();
    const ordered: T[][] = [];
    for (const row of rows) {
        const line = get(row)?.line;
        if (!line) {
            ordered.push([row]);
            continue;
        }
        const key = JSON.stringify([scope(row), line.model]);
        let group = groups.get(key);
        if (!group) {
            group = [];
            groups.set(key, group);
            ordered.push(group);
        }
        group.push(row);
    }
    for (const group of groups.values()) {
        group.sort((a, b) => get(a)!.line!.number - get(b)!.line!.number);
    }
    return ordered.flat();
}

export function displayBucket(catalog?: CatalogLabel) {
    return catalog?.line ? 6 : (catalog?.bucket ?? 5);
}

export function displayModelName(model: ChannelModel) {
    const line = model.catalog?.line;
    return line ? line.model + " · " + lineLabel(line) : model.name;
}

export function lineLabel(line: VideoLine) {
    return "线路 " + line.number + (line.unit === "count" ? " · 按条" : " · 按秒");
}

function lineSummary(line: VideoLine, catalog: CatalogLabel) {
    const { media, mediaCap, maxPromptChars, maxPromptBytes } = catalog;
    const stats = line.stats;
    const result = stats?.sample_count && stats.success_rate != null
        ? "成功率 " + stats.success_rate + "%（" + stats.sample_count + " 单）" : "暂无成功率样本";
    const timing = stats?.timed_count && stats.avg_latency_ms != null ? "平均 " + stats.avg_latency_ms / 1000 + " 秒" : "暂无耗时样本";
    return [catalog.summary, "提示词 " + maxPromptChars + " 字" + (maxPromptBytes ? " / " + maxPromptBytes + " 字节" : ""),
        "图 " + (media?.images ?? 0) + " · 视频 " + (media?.videos ?? 0) + " · 音频 " + (media?.audios ?? 0) + " · 合计 " + mediaCap,
        result, timing].join(" · ");
}

// Local selection keys must be stable when the service reorders lines. Never send these keys on the wire.
export function expandCatalog(data: ApiModel[], requireLines = false) {
    const rows: (ApiModel & { line?: VideoLine })[] = [];
    const ids = new Set<string>();
    for (const item of data) {
        if (!item || typeof item.id !== "string" || !/^[\w.-]{1,160}$/.test(item.id) || ids.has(item.id)) throw Error("invalid catalog");
        ids.add(item.id);
        if (item.kind !== "video" || item.pricing?.call_disabled || (!requireLines && !item.pricing?.lines)) {
            rows.push(item);
            continue;
        }
        const lines = item.pricing?.lines;
        if (!Array.isArray(lines) || !lines.length) throw Error("missing video lines");
        const numbers = new Set<number>();
        for (const entry of lines) {
            const { code, unit, number, canvas, canvas_check: check, constraints, limits, stats, prompt_rule, pricing } = entry;
            if (!["count", "second"].includes(unit) || typeof code !== "string" || !/^[\w.@-]{1,64}$/.test(code) || !Number.isSafeInteger(number) || number < 1 || numbers.has(number) ||
                !canvas?.seconds?.length || !canvas.seconds.every(n => Number.isSafeInteger(n) && n > 0) ||
                !canvas.resolutions?.length || !canvas.ratios?.length || !canvas.media || !constraints ||
                Object.values(canvas.media).some(n => !Number.isSafeInteger(n) || n < 0) ||
                (limits && !Array.isArray(limits.rows)) ||
                (constraints.output_audio_field && !["audio", "generate_audio"].includes(constraints.output_audio_field)) ||
                !Number.isSafeInteger(check?.max_prompt_chars) || check.max_prompt_chars! < 1 ||
                !Number.isSafeInteger(check.media_cap) || check.media_cap! < 0 || pricing?.call_disabled !== false ||
                (check.max_prompt_bytes != null && (!Number.isSafeInteger(check.max_prompt_bytes) || check.max_prompt_bytes < 1)) ||
                (prompt_rule?.max_chars != null && prompt_rule.max_chars !== check.max_prompt_chars) ||
                (prompt_rule?.max_bytes != null && prompt_rule.max_bytes !== check.max_prompt_bytes))
                throw Error("invalid video line");
            numbers.add(number);
            // The version 1 proof does not cover the optional generate_audio field.
            // Keep the service default for that field on verified canvas submissions.
            const rules = check.fidelity_version === 1 && constraints.output_audio_field === "generate_audio"
                ? { ...constraints, output_audio_field: null } : constraints;
            const line = { model: item.id, code, unit, number, defaultResolution: canvas.default_resolution, constraints: rules, limits, stats, hint: prompt_rule?.hint };
            const id = item.id + ".line-" + code.replaceAll("@", "-");
            rows.push({ id, kind: "video", line, pricing, canvas, canvas_check: check });
        }
    }
    return rows;
}

export function mergeCatalog(group: ModelGroup, data: ApiModel[], requireLines = false) {
    const previous = new Map(group.models.map(m => [m.name, m]));
    const incoming: ChannelModel[] = [];
    const seen = new Set<string>();
    for (const item of expandCatalog(data, requireLines)) {
        if (seen.has(item.id) ||
            !["video","image","text","audio"].includes(item.kind) || typeof item.pricing?.call_disabled !== "boolean") throw new Error("invalid catalog");
        seen.add(item.id);
        if (item.pricing.call_disabled) continue;
        const legacy = item.line && previous.get(item.line.model);
        const old = previous.get(item.id) ?? (legacy && !legacy.legacyLineName ? legacy : undefined);
        previous.delete(item.id);
        const scriptId = old?.scriptId && !old.scriptId.startsWith("cger-") && old.capability === item.kind ? old.scriptId : "cger-" + item.kind;
        const catalog = label(item);
        if (item.line) {
            catalog.line = item.line;
            catalog.summary = lineSummary(item.line, catalog);
        }
        incoming.push({ ...old, name: item.id, capability: item.kind, scriptId, catalog, unavailable: false });
    }
    incoming.sort((a,b) => a.catalog!.bucket - b.catalog!.bucket || a.catalog!.price - b.catalog!.price || a.name.localeCompare(b.name));
    // Retain earlier bindings for polling existing jobs. Hidden entries cannot start new jobs.
    const hidden = Array.from(previous.values(), model => {
        const choices = incoming.filter(m => m.catalog?.line?.model === model.name);
        const legacyLineName = model.legacyLineName ?? (choices.length === 1 && model.scriptId === "cger-video" ? choices[0].name : undefined);
        return { ...model, ...(legacyLineName && { legacyLineName }), unavailable: true };
    });
    return [...groupVideoLines(incoming, m => m.catalog), ...hidden];
}

export function sameVideoTerms(before: CatalogLabel, after: CatalogLabel) {
    const terms = (catalog: CatalogLabel) => {
        const { line, summary, warning, ...fields } = catalog;
        if (!line) return null;
        const { stats, ...rules } = line;
        return JSON.stringify([fields, rules]);
    };
    return !!before.line && terms(before) === terms(after);
}

export async function readCatalog(group: ModelGroup, signal: AbortSignal, previous?: string): Promise<{ models: ChannelModel[]; tag?: string }> {
    // A saved third-party address must never be used for this automatic authenticated request.
    const suffix = "?view=lines" + (previous ? "&catalog_tag=" + encodeURIComponent(previous) : "");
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
    return { models:mergeCatalog(group, body.data, true), tag };
}
