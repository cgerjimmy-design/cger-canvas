import { useEffect, useState } from "react";
import { findGroupModel, type AiConfig } from "@workbench/stores/use-config-store";
import { isCgerUrl } from "../model-utils";
import { generationPrice } from "./generation-price";
import { priceYuan } from "./video-price";
import { previewUnits } from "./video-preview";
import type { BudgetSpec } from "@workbench/components/canvas/shots/production-cost-reservation";

export type DisplayPrice = { label: string; title: string; amount?: number; rate?: string };
type Result = { key: string; spec: string; catalog: unknown; units: number | null };

// Refresh even when the user leaves the same model and settings selected.
// Only the current generation of the effect may replace a quote.
export function useVideoPrice(config: AiConfig, spec?: BudgetSpec): DisplayPrice {
    const found = spec && findGroupModel(config, config.model);
    const catalog = found?.model?.catalog;
    const key = found?.model?.scriptId === "cger-video" && !found.model.unavailable && isCgerUrl(found.channel.baseUrl) &&
        (catalog?.line?.model ?? found.model.name) === spec?.model && catalog?.line?.code === spec?.billing && catalog?.videoPrices?.preview ? found.group.apiKey?.trim() : "";
    const signature = spec && JSON.stringify(spec);
    const [result, setResult] = useState<Result>();
    useEffect(() => {
        setResult(undefined);
        if (!key || !signature) return;
        const stamp = { key, spec:signature, catalog };
        let request: AbortController | undefined;
        let timer: number;
        const cancel = () => {
            window.clearTimeout(timer);
            request?.abort();
            request = undefined;
        };
        const run = async () => {
            if (document.hidden || request) return;
            const current = new AbortController();
            request = current;
            const units = await previewUnits(key, JSON.parse(signature), current.signal).catch(() => null);
            if (request !== current || current.signal.aborted) return;
            request = undefined;
            setResult({ ...stamp, units });
            timer = window.setTimeout(run, 15_000);
        };
        const resume = () => {
            cancel();
            setResult(undefined);
            if (!document.hidden) timer = window.setTimeout(run, 120);
        };
        const offline = () => { cancel(); setResult({ ...stamp, units:null }); };
        timer = window.setTimeout(run, 240);
        document.addEventListener("visibilitychange", resume);
        window.addEventListener("focus", resume);
        window.addEventListener("pageshow", resume);
        window.addEventListener("online", resume);
        window.addEventListener("offline", offline);
        return () => {
            cancel();
            document.removeEventListener("visibilitychange", resume);
            window.removeEventListener("focus", resume);
            window.removeEventListener("pageshow", resume);
            window.removeEventListener("online", resume);
            window.removeEventListener("offline", offline);
        };
    }, [key, signature, catalog]);
    const local = generationPrice(config, !!spec?.videos);
    if (!key || !signature || !spec) return local;
    const fresh = result && result.key === key && result.spec === signature && result.catalog === catalog ? result : undefined;
    const details = spec.resolution + " · " + spec.seconds + " 秒 · " + (spec.ratio ?? "16:9");
    if (!fresh) return { label:"核价中…", title:details };
    if (fresh.units === null) return { label:"暂无法核价",title: details + "，请检查连接、规格、参考素材和密钥权限。" };
    const amount = fresh.units / 1000;
    const rate = "amount" in local && local.amount === amount && "rate" in local ? local.rate : undefined;
    return { label: priceYuan(fresh.units), title: details + " · 本单 " + priceYuan(fresh.units), amount, rate };
}
