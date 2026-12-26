import { useEffect, useRef, useState } from "react";
import { parseSettlementIds, readSettlements } from "./production-settlements";
import { useConfigStore } from "@workbench/stores/use-config-store";
import { isCgerUrl } from "@workbench/lib/model-utils";
import { readBill } from "./production-bill";
import { binding, digest, type Target } from "./production-cost-query";
import { yuan, type Ledger } from "./production-cost-data";

type Draft = { version?: string; reference?: string; ratio?: string; proof?: string };
type Line = Omit<ReturnType<typeof readBill>[number], "id" | "mask"> & { order: string; account: string; remote?: boolean };
type Props = { episode: string; ledger: Ledger; list: Target[]; save: (next: Ledger) => Promise<boolean> };
const references = ["纯文本", "图", "视频", "音频", "图+视频", "图+音频", "视频+音频", "图+视频+音频"];

export function BillImport(props: Props) {
    return <>
        <ImportPanel {...props} remote />
        <ImportPanel {...props} />
    </>;
}

function ImportPanel({ episode, ledger, list, save, remote }: Props & { remote?: boolean }) {
    const [lines, setLines] = useState<Line[]>([]);
    const [draft, setDraft] = useState(new Map<string, Draft>());
    const [message, setMessage] = useState("");
    const [loading, setLoading] = useState(false);
    const [account, setAccount] = useState("");
    const [input, setInput] = useState("");
    const request = useRef<AbortController | undefined>(undefined);
    useEffect(() => () => request.current?.abort(), []);
    const available = [...new Set(list.map(t => t.run.account).filter(Boolean))];
    const [page, setPage] = useState(0);
    const known = new Set(ledger.orders.map(row => row.order));
    const assets = new Set(ledger.orders.map(row => row.asset).filter(Boolean));
    const channels = useConfigStore(s => s.config.channels);
    const accounts = new Map<string, string>();
    for (const channel of channels) {
        if (!isCgerUrl(channel.baseUrl)) continue;
        for (const g of channel.groups) {
            const key = g.apiKey?.trim();
            if (key) accounts.set(digest(key), key);
        }
    }
    const versions = new Map(list.map(t => [t.run.version, t]));
    function update(id: string, patch: Draft) {
        setDraft(prev => new Map(prev).set(id, { ...prev.get(id), proof: undefined, ...patch }));
    }
    async function load(file: File) {
        setLines([]);
        setDraft(new Map());
        setLoading(true);
        setMessage("");
        try {
            if (file.size > 16 * 1024 * 1024) throw Error();
            const decoded = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
            const rows = readBill(decoded);
            const results = rows.map(({ id, mask, ...row }) => {
                const matches = [...accounts].filter(([, key]) => key.slice(0, 6) + "…" + key.slice(-5) === mask);
                return { ...row, order: digest(id), account: matches.length === 1 ? matches[0][0] : "" };
            });
            setLines(results);
            setPage(0);
            setMessage(results.length + " 笔明细。请逐笔关联并核实，未勾选项跳过。");
        } catch {
            setMessage("请使用完整的 CGER 客户对账单 CSV，文件须为 UTF-8 且不超过 16 MB。");
        } finally {
            setLoading(false);
        }
    }
    async function fromRelay() {
        const ids = parseSettlementIds(input);
        const key = accounts.get(account);
        if (!ids || !key || !available.includes(account)) {
            setMessage("请选择付款组，输入 1 至 50 个不同的完整任务编号。");
            return;
        }
        const controller = new AbortController();
        request.current = controller;
        setLines([]);
        setDraft(new Map());
        setLoading(true);
        setMessage("");
        try {
            const rows = await readSettlements(key, ids, controller.signal);
            if (controller.signal.aborted) return;
            setLines(rows.map(({ id, ...row }) => ({ ...row, order: digest(id), account, remote: true })));
            setInput("");
            setPage(0);
            setMessage("共 " + rows.length + " 笔，请按输入顺序核对版本。");
        } catch (e) {
            if (!controller.signal.aborted) setMessage(e instanceof Error && /^(密钥|当前中转站|查询过于频繁|中转站暂时|结算回执)/.test(e.message)
                ? e.message : "核单请求未完成。请检查连接或改用对账单 CSV。");
        } finally {
            if (!controller.signal.aborted) setLoading(false);
        }
    }
    function options(line: Line) {
        return list.filter(t => t.run.account === line.account && t.run.model === line.model &&
            (line.failed || (t.run.asset && !assets.has(t.run.asset))));
    }
    function reason(line: Line) {
        if (known.has(line.order)) return "原单已登记";
        if (line.reason) return line.reason;
        const key = accounts.get(line.account);
        if (!key || (!line.remote && [...accounts.values()].filter(other => other.slice(0, 6) === key.slice(0, 6) && other.slice(-5) === key.slice(-5)).length !== 1))
            return "付款组无法唯一核对";
        if (!options(line).length) return "本集无可关联版本";
        return "";
    }
    async function commit() {
        const next = [...ledger.orders];
        const claimed = new Set(assets);
        for (const line of lines) {
            const choice = draft.get(line.order);
            if (!choice?.proof) continue;
            const target = versions.get(choice.version || "");
            if (!target || choice.proof !== binding(target) || reason(line) || !options(line).includes(target) || !choice.reference ||
                !choice.ratio || !/^(\d{1,3}:\d{1,3}|auto|adaptive)$/.test(choice.ratio)) {
                update(line.order, {});
                setMessage("版本或规格已变化，已取消勾选，请重新核对。");
                return;
            }
            const asset = line.failed ? "" : target.run.asset;
            if (asset && claimed.has(asset)) {
                setMessage("同一成片关联多笔订单，请取消重复项。");
                return;
            }
            if (asset) claimed.add(asset);
            next.push({ ...target.run, asset, episode, order: line.order, model: line.model, seconds: line.seconds,
                resolution: line.resolution, reference: choice.reference, ratio: choice.ratio,
                evidence: line.remote ? "中转站原单核验" : "CGER 对账单 CSV", charge: line.charge, refund: line.refund ?? null,
                failed: line.failed, confirmed: true });
        }
        if (await save({ ...ledger, orders: next, checked: ledger.checked.filter(k => !k.startsWith(digest(episode) + ":")) })) {
            setMessage("已追加 " + (next.length - ledger.orders.length) + " 笔已核订单。");
            setLines([]);
            setDraft(new Map());
        }
    }
    const stale = lines.filter(line => {
        const choice = draft.get(line.order);
        if (!choice?.proof) return false;
        const target = versions.get(choice.version || "");
        return !target || choice.proof !== binding(target) || !!reason(line);
    });
    useEffect(() => {
        if (!stale.length) return;
        for (const line of stale) update(line.order, {});
        setMessage("版本或规格已变化，已取消勾选，请重新核对。");
    }, [stale]);
    const ready = lines.filter(line => draft.get(line.order)?.proof && !reason(line)).length;
    const pages = Math.ceil(lines.length / 25);
    return <details className="sb-cost-import">
        <summary>{remote ? "中转站核单" : "导入 CGER 对账单 CSV"}</summary>
        {remote ? <>
            <p>仅在点击查询时向 CGER 发送所选付款组的任务编号。每次最多 50 笔，按空格、逗号或换行分隔。</p>
            <div className="sb-row">
                <label>付款组<select disabled={loading} value={account} onChange={e => {
                    setAccount(e.target.value);
                    setLines([]);
                    setDraft(new Map());
                    setMessage("");
                }}>
                    <option value="">请选择</option>
                    {available.map(id => <option value={id} key={id}>付款组 {id.slice(0, 6)}</option>)}
                </select></label>
                <button disabled={loading || !account || !input.trim()} onClick={fromRelay}>从中转站核单</button>
            </div>
            <textarea className="sb-wide" aria-label="待核任务编号" autoComplete="off" spellCheck={false} maxLength={4096}
                disabled={loading} value={input} onChange={e => { setInput(e.target.value); setLines([]); setDraft(new Map()); setMessage(""); }} />
        </> : <>
        <p>仅在本机读取。请在中转站下载客户对账单，按明细行号对照原单。完成单按实际消费核对，退款单同时核对资金流水。</p>
        <input type="file" accept=".csv" aria-label="选择 CGER 对账单" disabled={loading} onChange={e => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void load(file);
        }} />
        </>}
        {message && <p role="status">{message}</p>}
        {lines.length > 0 && <div className="sb-row">
            {pages > 1 && <>
                <button disabled={!page} onClick={() => setPage(page - 1)}>上一页</button>
                <span>{page + 1} / {pages}</span>
                <button disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>下一页</button>
            </>}
            <button disabled={!ready || stale.length > 0} onClick={commit}>追加已核 {ready} 笔</button>
            <button onClick={() => { setLines([]); setDraft(new Map()); setMessage(""); }}>清空预览</button>
        </div>}
        <div className="sb-cost-preview">
            {lines.slice(page * 25, page * 25 + 25).map((line, i) => {
                const skip = reason(line);
                const choice = draft.get(line.order);
                return <div key={line.order} className="sb-cost-form">
                    <strong>明细 {page * 25 + i + 1} · {skip || line.model + " · " + line.resolution + " · " + line.seconds + " 秒"}</strong>
                    {!skip && <>
                        <span>付款组 {line.account.slice(0, 6)} · {line.failed ? "已退款" : "已完成"} · 实扣 {yuan(line.charge)} · 退款 {yuan(line.refund)}</span>
                        <label>版本<select value={choice?.version || ""} onChange={e => update(line.order, { version: e.target.value })}>
                            <option value="">请选择</option>
                            {options(line).map(t => <option key={t.run.version} value={t.run.version}>{t.label}</option>)}
                        </select></label>
                        <label>画幅<input placeholder="如 9:16" value={choice?.ratio || ""} onChange={e => update(line.order, { ratio: e.target.value.trim() })} /></label>
                        <label>参考<select value={choice?.reference || ""} onChange={e => update(line.order, { reference: e.target.value })}>
                            <option value="">请选择</option>
                            {references.map(v => <option key={v}>{v}</option>)}
                        </select></label>
                        <label><input type="checkbox" checked={!!choice?.proof}
                            disabled={!choice?.version || !choice.reference || !choice.ratio}
                            onChange={e => {
                                const target = versions.get(choice?.version || "");
                                update(line.order, { proof: e.target.checked && target ? binding(target) : undefined });
                            }} />原单与版本已核实</label>
                    </>}
                </div>;
            })}
        </div>
    </details>;
}
