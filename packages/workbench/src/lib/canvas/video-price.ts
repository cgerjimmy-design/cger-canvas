import type { ChannelModel } from "@infinite-canvas/shared/channels";

export type VideoPrices = NonNullable<NonNullable<ChannelModel["catalog"]>["videoPrices"]>;
type Band = VideoPrices["rate_bands"][string][number];
export const priceYuan = (units: number) => "¥" + (units / 1000).toFixed(3).replace(/0$/, "");
const valid = (v: number) => Number.isSafeInteger(v) && v > 0;

// The catalog enumerates order totals in thousandths of a yuan. The bands are labels only.
export function videoTotal(pricing: Partial<VideoPrices>, size: string, seconds: number, reference: boolean) {
    const table = reference ? pricing.video_reference_units : pricing.duration_units;
    if (!table || !Number.isSafeInteger(seconds) || seconds < 1) return null;
    const res = Object.keys(table).find(k => k.toLowerCase() === size.toLowerCase());
    if (!res) return null;
    const amount = table[res]?.[seconds];
    if (!valid(amount)) return null;
    const bands = reference ? pricing.video_reference_bands : pricing.rate_bands;
    const band = bands?.[res]?.find(b => b.first <= seconds && seconds <= b.last);
    let rate = band && valid(band.units) && (band.unit === "second" ? band.units * seconds : band.units) === amount
        ? rateLabel(band) : "";
    const before = bands?.[res]?.find(b => b.unit === "second" && b.last + 1 === band?.first);
    if (before && band?.unit === "count" && band.last > band.first && band.units <= before.units * band.first && band.units >= before.units * before.last)
        rate = rateLabel(before) + " · 封顶 " + priceYuan(band.units);
    const unit = [res, seconds + " 秒", reference ? "含参考视频" : "", rate].filter(Boolean).join(" · ");
    return { amount, unit, rate };
}

export function rateLabel(b: Band) {
    return priceYuan(b.units) + (b.unit === "second" ? "/秒" : "/条");
}

export function summarizeVideo(prices: VideoPrices) {
    const rows = Object.values(prices.rate_bands).flat();
    const timed = rows.filter(r => r.unit === "second");
    const rates = (timed.length ? timed : rows).map(b => b.units);
    if (!rates.length || !rates.every(valid)) throw Error("invalid price bands");
    const price = Math.min(...rates);
    const fee = priceYuan(price) + (timed.length ? "/秒" : "/条") + (new Set(rates).size > 1 || timed.length && timed.length < rows.length ? " 起" : "");
    return { price: price / 1000, bucket: timed.length ? 1 : 0, fee };
}

export function selectedVideoPrice(catalog: ChannelModel["catalog"], quality: string, seconds: number, reference: boolean) {
    if (!catalog?.videoPrices) return catalog?.fee;
    const normalized = quality === "low" ? "480p" : ["auto","medium","high"].includes(quality) ? "720p"
        : /^\d+$/.test(quality) ? quality + "p" : quality;
    const size = catalog.resolutions?.length === 1 ? catalog.resolutions[0] : normalized;
    const hit = videoTotal(catalog.videoPrices, size, seconds, reference);
    if (!hit) return catalog.fee + " · 需选规格";
    return hit.rate || (seconds + " 秒 " + priceYuan(hit.amount));
}
