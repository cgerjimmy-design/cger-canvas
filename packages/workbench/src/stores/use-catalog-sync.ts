import { create } from "zustand";
import type { ModelGroup } from "@infinite-canvas/shared/channels";
import { isCatalogEndpoint, readCatalog } from "@workbench/lib/cger-catalog";
import { channelWrites, updateChannels, useConfigStore } from "./use-config-store";

type Status = { kind: "busy" | "ok" | "error"; text: string };
export const useCatalogSync = create<Record<string, Status>>(() => ({}));
type Entry = { channelId: string; group: ModelGroup };
const active = new Map<string, AbortController>();
let started = false;
// Never persist a revision or reuse it after credentials, model bindings or accounts change.
const revisions = new WeakMap<ModelGroup["models"], string>();

function entries() {
    const result = new Map<string, Entry>();
    for (const channel of useConfigStore.getState().config.channels) {
        if (!isCatalogEndpoint(channel.baseUrl)) continue;
        for (const group of channel.groups) {
            if (group.apiKey?.trim()) result.set(group.id, { channelId: channel.id, group });
        }
    }
    return result;
}

export async function syncCatalog(id: string) {
    if (active.has(id)) return;
    const entry = entries().get(id);
    if (!entry) return;
    const { group, channelId } = entry;
    const controller = new AbortController();
    const signal = controller.signal;
    active.set(id, controller);
    function status(kind: Status["kind"], text: string) {
        if (!signal.aborted) useCatalogSync.setState({ [id]: { kind, text } });
    }
    const timeout = window.setTimeout(() => {
        status("error", "目录查询超时，请检查网络 · 未更新目录");
        controller.abort();
    }, 20_000);
    status("busy", "正在同步可用模型…");
    try {
        await channelWrites.flush();
        signal.throwIfAborted();
        const { models, tag } = await readCatalog(group, signal, revisions.get(group.models));
        signal.throwIfAborted();
        const latest = entries().get(id);
        if (!latest || latest.channelId !== channelId || latest.group.apiKey !== group.apiKey) return;
        if (latest.group.models !== group.models && JSON.stringify(latest.group.models) !== JSON.stringify(group.models)) return;
        if (JSON.stringify(latest.group.models) !== JSON.stringify(models)) {
            const current = useConfigStore.getState().config.channels;
            await updateChannels(current.map(c => c.id !== channelId ? c : { ...c,
                groups: c.groups.map(g => g.id !== id ? g : { ...g, models }),
            }));
        }
        signal.throwIfAborted();
        const saved = entries().get(id);
        if (tag && saved && saved.channelId === channelId && saved.group.apiKey === group.apiKey &&
            (saved.group.models === models || JSON.stringify(saved.group.models) === JSON.stringify(models))) {
            revisions.set(saved.group.models, tag);
        }
        const count = models.filter(m => !m.unavailable).length;
        status("ok", count ? "已同步 " + count + " 个可用模型" : "已连通 · 这把 Key 暂无可用模型");
    } catch (error) {
        if (signal.aborted) return;
        const reason = error instanceof Error && /^HTTP \d+ · /.test(error.message) ? error.message : "无法同步，请检查网络或测试连接";
        const latest = entries().get(id);
        if (/^HTTP (401|403) · /.test(reason) && latest?.group.apiKey === group.apiKey && latest?.channelId === channelId) {
            status("error", reason + " · 该组模型已隐藏");
            if (latest.group.models.some(m => !m.unavailable)) {
                const current = useConfigStore.getState().config.channels;
                await updateChannels(current.map(c => c.id !== channelId ? c : { ...c, groups: c.groups.map(g =>
                    g.id !== id ? g : { ...g, models: g.models.map(m => ({ ...m, unavailable: true })) }),
                })).catch(() => status("error", reason + " · 未能保存目录"));
            }
        } else status("error", reason + " · 未更新目录");
    } finally {
        window.clearTimeout(timeout);
        if (controller === active.get(id)) active.delete(id);
    }
}

export function startCatalogSync() {
    if (started || location.protocol !== "file:") return;
    started = true;
    let previous = new Map<string, Entry>();
    const track = () => {
        const next = entries();
        for (const [id, old] of previous) {
            const current = next.get(id);
            if (current?.channelId === old.channelId && current.group.apiKey === old.group.apiKey) continue;
            revisions.delete(old.group.models);
            active.get(id)?.abort();
            active.delete(id);
            useCatalogSync.setState(state => {
                const rest = { ...state };
                delete rest[id];
                return rest;
            }, true);
        }
        const changed = [...next].filter(([id, value]) => previous.get(id)?.channelId !== value.channelId || previous.get(id)?.group.apiKey !== value.group.apiKey);
        previous = next;
        for (const [id] of changed) queueMicrotask(() => void syncCatalog(id));
    };
    useConfigStore.subscribe((s, before) => {
        if (s.config.channels !== before.config.channels) track();
    });
    track();
    function refresh() {
        if (document.visibilityState === "visible") for (const id of entries().keys()) void syncCatalog(id);
    }
    // Revalidate on wake even when WebKit suspended the timer in the background.
    window.setInterval(refresh, 15_000);
    window.addEventListener("focus", refresh);
    window.addEventListener("pageshow", refresh);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("online", refresh);
}
