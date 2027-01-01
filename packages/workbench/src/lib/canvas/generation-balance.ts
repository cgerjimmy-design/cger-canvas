import { expandCatalog } from "../cger-catalog";
import { PluginError } from "@infinite-canvas/shared/plugins";
import { findGroupModel, type AiConfig } from "@workbench/stores/use-config-store";
import { cgerBase, isCgerUrl } from "../model-utils";
import type { CanvasSession } from "./canvas-session";
import { videoQuoteSpec } from "@workbench/services/api/video";
import { episodeOf } from "@workbench/components/canvas/shots/production-data";
import { previewUnits } from "./video-preview";
import type { BudgetSpec } from "@workbench/components/canvas/shots/production-cost-reservation";
import { generationPrice } from "./generation-price";

const checking = new WeakMap<CanvasSession, Set<string>>();

// Query the exact group used for this new request. Resuming an existing job never calls this.
export async function checkGenerationBalance(session: CanvasSession, node: { readonly id: string }, config: AiConfig, video: boolean, parent: AbortSignal, selection?: BudgetSpec) {
    const found = findGroupModel(config, config.model);
    const original = session.getSnapshot().nodes.find(item => item.id === node.id);
    const key = found?.group.apiKey?.trim();
    if (!original) throw new PluginError("PLUGIN_NOT_FOUND");
    if (!found?.model || !key || !isCgerUrl(found.channel.baseUrl) || found.model.scriptId !== "cger-" + found.model.capability) return;
    const quote = generationPrice(config, video);
    let amount = "amount" in quote && typeof quote.amount === "number" ? quote.amount : undefined;
    if (amount === 0 && found.model.capability !== "video") return;
    const active = checking.get(session) ?? new Set<string>();
    if (active.has(node.id)) throw new PluginError("CGER_BALANCE_PENDING");
    checking.set(session, active);
    active.add(node.id);
    const signal = AbortSignal.any([session.signal, parent]);
    try {
        let strict = false;
        if (found.model.capability === "video") {
            const quoted = selection && found.model.catalog?.videoPrices?.preview
                ? await previewUnits(key, selection, signal).catch(() => { throw new PluginError("CGER_BUDGET_UNKNOWN"); })
                : undefined;
            if (quoted !== undefined) {
                if (!selection?.images && !selection?.videos && !selection?.audios && !selection?.start_image &&
                    amount !== undefined && Math.round(amount * 1000) !== quoted) throw new PluginError("CGER_QUOTE_CHANGED");
                amount = quoted / 1000;
            }
            const { ledgerStore, money, quote: calculate } = await import("@workbench/components/canvas/shots/production-cost-data");
            const parentShot = original.metadata?.versionOf ? session.getSnapshot().nodes.find(n=>n.id===original.metadata?.versionOf) : undefined;
            const ep = episodeOf(parentShot ?? original);
            const ledger = await ledgerStore(session.projectId).catch(() => {throw new PluginError("CGER_BUDGET_UNKNOWN");});
            const budget = new Map(ledger.budgets).get(ep);
            if (budget !== undefined) {
                strict = true;
                const limit = money(budget);
                const spec = videoQuoteSpec(config,found.model.catalog);
                const line = found.model.catalog?.line;
                const path = line ? "/models?view=lines" : "/models/" + encodeURIComponent(found.model.name);
                const response = quoted !== undefined ? null : await fetch(cgerBase + path,{
                    method:"GET", credentials:"omit", redirect:"error", cache:"no-store",
                    headers:{Authorization:"Bearer "+key},signal:AbortSignal.any([signal,AbortSignal.timeout(10000)]),
                }).then(res=>res.ok?res.json():null).catch(()=>null);
                const info = line && response ? expandCatalog(response.data, true).find(m => m.id === found.model?.name && m.line?.code === line.code) : response;
                signal.throwIfAborted();
                const now = quoted !== undefined ? { amount: quoted } : info?.id===found.model.name && info.kind==="video" && info.pricing ?
                    calculate(info.pricing,spec.resolution,Number(spec.seconds),video):null;
                if (!now || limit===null || amount===undefined) throw new PluginError("CGER_BUDGET_UNKNOWN");
                if (now.amount > limit) throw new PluginError("CGER_BUDGET_LIMIT");
                if (now.amount !== Math.ceil(amount*1000-1e-8)) throw new PluginError("CGER_QUOTE_CHANGED");
            }
        }
        // A key can have generation access without balance access. The relay still enforces the charge atomically.
        const timeout = AbortSignal.timeout(20_000);
        const balance = await fetch(cgerBase + "/balance", {
            headers: { Authorization: "Bearer " + key }, credentials: "omit", redirect: "error", cache: "no-store", signal: AbortSignal.any([signal, timeout]),
        }).then(response => response.ok ? response.json() : null).catch(() => null);
        signal.throwIfAborted();
        if (timeout.aborted) throw new PluginError("CGER_BALANCE_TIMEOUT");
        if (session.getSnapshot().nodes.find(item => item.id === node.id) !== original) throw new PluginError("PLUGIN_INACTIVE");
        const available = balance?.available_balance;
        if (balance?.currency !== "CNY" || !/^\d+(\.\d+)?$/.test(String(available))) {
            if (strict) throw new PluginError("CGER_BUDGET_UNKNOWN");
            return;
        }
        if (Number(available) === 0 || (amount !== undefined && Number(available) < amount)) {
            window.dispatchEvent(new CustomEvent("cger:balance", { detail: found.group.id }));
            throw new PluginError("CGER_INSUFFICIENT_BALANCE");
        }
    } finally {
        active.delete(node.id);
    }
}
