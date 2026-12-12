import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { ModelGroup } from "@infinite-canvas/shared/channels";
import { cgerBase, isCgerUrl } from "@workbench/lib/model-utils";
import { useConfigStore } from "@workbench/stores/use-config-store";

const money = new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 6 });
async function loadBalance(key: string, signal: AbortSignal) {
    const response = await fetch(cgerBase + "/balance", {
        headers: { Authorization: "Bearer " + key },
        credentials: "omit", redirect: "error", cache: "no-store", signal,
    });
    if (response.status === 401) return "Key 无效或已停用";
    if (response.status === 403) {
        const detail = await response.json().catch(() => null);
        return detail?.error?.message === "IP denied" ? "当前 IP 不在 Key 允许范围内" : "当前 Key 无余额查询权限";
    }
    if (!response.ok) return "暂时无法查询余额";
    const data = await response.json();
    const value = data.available_balance;
    if (data.currency !== "CNY" || !/^\d+(\.\d+)?$/.test(String(value))) return "余额数据异常";
    return "可用余额 ¥" + money.format(Number(value));
}

export function CgerBalance({ group }: { group: ModelGroup }) {
    const key = group.apiKey?.trim();
    const [result, setResult] = useState("查询余额…");
    const [version, refresh] = useState(0);
    useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;
        setResult("查询余额…");
        const update = (event: Event) => {
            if ((event as CustomEvent).detail === group.id) refresh(v => v + 1);
        };
        window.addEventListener("cger:balance", update, { signal });
        if (key) void loadBalance(key, signal).then(
            value => { if (!signal.aborted) setResult(value); },
            () => { if (!signal.aborted) setResult("余额查询失败，点击重试"); },
        );
        return () => controller.abort();
    }, [key, group.id, version]);
    if (!key) return null;
    return <button type="button" className="inline-flex cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-1 text-xs font-medium tabular-nums hover:bg-muted"
        title={group.name + " · 当前 Key 可用金额，点击刷新"} onClick={() => refresh(v => v + 1)}>
        <span aria-live="polite">{result}</span><RefreshCw className="size-3" />
    </button>;
}

export function CanvasBalance() {
    const channels = useConfigStore(state => state.config.channels);
    const settings = useConfigStore(state => state.isConfigOpen);
    const groups = channels.filter(c => isCgerUrl(c.baseUrl)).flatMap(c => c.groups).filter(g => g.apiKey?.trim());
    const [selected, select] = useState("");
    const group = groups.find(g => g.id === selected) ?? groups[0];
    if (!group || settings) return null;
    return <div className="flex items-center gap-1">
        {groups.length > 1 && <select className="max-w-32 bg-transparent text-xs" aria-label="查询余额的分组" value={group.id} onChange={e => select(e.target.value)}>
            {groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
        </select>}
        <CgerBalance group={group} />
    </div>;
}
