import { PluginError } from "@infinite-canvas/shared/plugins";
import { findGroupModel, type AiConfig } from "@workbench/stores/use-config-store";
import { cgerBase, isCgerUrl } from "../model-utils";
import type { CanvasSession } from "./canvas-session";
import { generationPrice } from "./generation-price";

const checking = new WeakMap<CanvasSession, Set<string>>();

// Query the exact group used for this new request. Resuming an existing job never calls this.
export async function checkGenerationBalance(session: CanvasSession, node: { readonly id: string }, config: AiConfig, video: boolean, parent: AbortSignal) {
    const found = findGroupModel(config, config.model);
    const original = session.getSnapshot().nodes.find(item => item.id === node.id);
    const key = found?.group.apiKey?.trim();
    if (!original) throw new PluginError("PLUGIN_NOT_FOUND");
    if (!found?.model || !key || !isCgerUrl(found.channel.baseUrl) || found.model.scriptId !== "cger-" + found.model.capability) return;
    const quote = generationPrice(config, video);
    const amount = "amount" in quote && typeof quote.amount === "number" ? quote.amount : undefined;
    if (amount === 0) return;
    const active = checking.get(session) ?? new Set<string>();
    if (active.has(node.id)) throw new PluginError("CGER_BALANCE_PENDING");
    checking.set(session, active);
    active.add(node.id);
    const signal = AbortSignal.any([session.signal, parent]);
    try {
        // A key can have generation access without balance access. The relay still enforces the charge atomically.
        const timeout = AbortSignal.timeout(20_000);
        const balance = await fetch(cgerBase + "/balance", {
            headers: { Authorization: "Bearer " + key }, credentials: "omit", redirect: "error", cache: "no-store", signal: AbortSignal.any([signal, timeout]),
        }).then(response => response.ok ? response.json() : null).catch(() => null);
        signal.throwIfAborted();
        if (timeout.aborted) throw new PluginError("CGER_BALANCE_TIMEOUT");
        if (session.getSnapshot().nodes.find(item => item.id === node.id) !== original) throw new PluginError("PLUGIN_INACTIVE");
        const available = balance?.available_balance;
        if (balance?.currency !== "CNY" || !/^\d+(\.\d+)?$/.test(String(available))) return;
        if (Number(available) === 0 || (amount !== undefined && Number(available) < amount)) {
            window.dispatchEvent(new CustomEvent("cger:balance", { detail: found.group.id }));
            throw new PluginError("CGER_INSUFFICIENT_BALANCE");
        }
    } finally {
        active.delete(node.id);
    }
}
