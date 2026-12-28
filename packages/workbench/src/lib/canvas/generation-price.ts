import { findGroupModel, type AiConfig } from "@workbench/stores/use-config-store";
import { priceYuan, videoTotal } from "./video-price";
import { videoDurations } from "./video-route-defaults";
import { videoQuoteSpec } from "@workbench/services/api/video";
import { imageSizePresets } from "../media-size";
import { isCgerUrl } from "../model-utils";
import { getGenerationCount } from "./canvas-generation-helpers";

const unknown = { label: "暂无报价", title: "当前渠道未提供对应报价，实际费用以渠道结算为准。" };

// This is a local estimate from the same account's last catalog, never a billable request.
export function generationPrice(config: AiConfig, hasVideoReference = false) {
    const found = findGroupModel(config, config.model);
    const meta = found?.model,
        price = meta?.catalog;
    if (!price || meta?.unavailable || !found || !isCgerUrl(found.channel.baseUrl) || meta.scriptId !== "cger-" + meta.capability)
        return unknown;
    if (price.bucket === 3) return { label: price.fee.replace(" token", ""), title: "输入单价，输出及实际用量另计。" + price.fee };
    const bySecond = price.bucket === 1;
    let spec: string | undefined;
    let count = 1;
    if (meta.capability === "video") {
        const allowed = videoDurations(meta.name, price.seconds);
        const { resolution, seconds } = videoQuoteSpec(config, { ...price, seconds: allowed });
        if (!resolution || (allowed?.length && !allowed.includes(Number(seconds))) || (Number(config.videoSeconds) > 30 && Number(config.videoSeconds) !== Number(seconds)))
            return { label: "请选规格", title: "请先选择此模型支持的清晰度和时长。" };
        if (price.videoPrices) {
            const selected = videoTotal(price.videoPrices, resolution, Number(seconds), hasVideoReference);
            if (!selected) return { label: "请选规格", title: "当前时长、清晰度或素材组合没有报价。" };
            return { amount: selected.amount / 1000, label: "约 " + priceYuan(selected.amount), rate: selected.rate,
                title: selected.unit + " · 本单 " + priceYuan(selected.amount) };
        }
        spec = resolution;
        if (bySecond) count = Number(seconds);
    } else if (meta.capability === "image") {
        spec = Object.keys(imageSizePresets).find((s) => Object.values(imageSizePresets[s]).includes(config.size)) || "1k";
        count = getGenerationCount(config.count);
    }
    const entries = Object.entries(price.prices ?? {});
    const rate =
        entries.find(([key]) => key.toLowerCase() === spec?.toLowerCase())?.[1] ??
        price.prices?.["*"] ??
        (!price.fee.includes("起") && entries.every(([, amount]) => amount === price.price) ? price.price : undefined);
    if (rate === undefined || !Number.isFinite(rate) || rate < 0 || !Number.isFinite(count) || count <= 0) return unknown;
    const unit = ["条", "秒", "张", "", "次"][price.bucket];
    if (!unit) return unknown;
    const ref = bySecond && hasVideoReference && spec ? price.referenceVideo?.[spec.toLowerCase()] : undefined;
    // Convert the unit rate back to integer credits before rounding the whole order.
    const total = ref
        ? Number((Math.round(Math.round(rate / ref.step) * count * ref.multiplier) * ref.step).toFixed(8))
        : Number((count * rate).toFixed(8));
    if (!Number.isFinite(total) || (total === 0 && rate > 0)) return unknown;
    if (ref) return {
        amount: total,
        label: "约 ¥" + total,
        title: spec + " · " + count + " 秒，含参考视频，基础积分 × " + ref.multiplier + "，按整单四舍五入，预计 ¥" + total + "。以实际结算为准。",
    };
    return {
        amount: total,
        label: "约 ¥" + total,
        title:
            (spec && meta.capability === "video" ? spec + " · " : "") +
            "¥" +
            rate +
            "/" +
            unit +
            " × " +
            count +
            unit +
            "，预计 ¥" +
            total +
            "。以当前 Key 的最新目录估算，结算以实际用量为准。",
    };
}
