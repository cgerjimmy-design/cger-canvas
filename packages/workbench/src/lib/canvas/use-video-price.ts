import { useEffect, useState } from "react";
import { findGroupModel, type AiConfig } from "@workbench/stores/use-config-store";
import { isCgerUrl } from "../model-utils";
import { generationPrice } from "./generation-price";
import { priceYuan } from "./video-price";
import { previewUnits } from "./video-preview";
import type { BudgetSpec } from "@workbench/components/canvas/shots/production-cost-reservation";

export type DisplayPrice = { label: string; title: string; amount?: number; rate?: string };
type Result = { key: string; spec: string; catalog: unknown; units: number | null };

// Show the selected catalog total immediately. Only the matching account and selection can replace it.
export function useVideoPrice(config: AiConfig, spec?: BudgetSpec): DisplayPrice {
    const found = spec && findGroupModel(config, config.model);
    const catalog = found?.model?.catalog;
    const key = found?.model?.scriptId === "cger-video" && !found.model.unavailable && isCgerUrl(found.channel.baseUrl) &&
        found.model.name === spec?.model && catalog?.videoPrices?.preview ? found.group.apiKey?.trim() : "";
    const signature = spec && JSON.stringify(spec);
    const [result, setResult] = useState<Result>();
    useEffect(() => {
        if (!key || !signature) { setResult(undefined); return; }
        const controller = new AbortController();
        const t = setTimeout(async () => {
            const units = await previewUnits(key, JSON.parse(signature), controller.signal).catch(() => null);
            if (!controller.signal.aborted) setResult({key, spec:signature, catalog, units});
        }, 240);
        return () => { clearTimeout(t); controller.abort(); };
    }, [key, signature, catalog]);
    const local = generationPrice(config, !!spec?.videos);
    if (!key || !signature || !spec) return local;
    const fresh = result && result.key === key && result.spec === signature && result.catalog === catalog ? result : undefined;
    const details = spec.resolution + " · " + spec.seconds + " 秒 · " + (spec.ratio ?? "16:9");
    if (!fresh) return spec.images || spec.videos || spec.audios || spec.start_image
        ? { label:"核价中…", title:details } : local;
    if (fresh.units === null) return { label:"暂无法核价",title: details + "，请检查规格、参考素材和密钥权限。" };
    const amount = fresh.units / 1000;
    const rate = "amount" in local && local.amount === amount && "rate" in local ? local.rate : undefined;
    return { label: priceYuan(fresh.units), title: details + " · 本单 " + priceYuan(fresh.units), amount, rate };
}
