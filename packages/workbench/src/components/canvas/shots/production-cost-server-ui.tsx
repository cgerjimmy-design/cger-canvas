import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CanvasSession, CanvasSessionSnapshot } from "@workbench/lib/canvas/canvas-session";
import { isCgerUrl } from "@workbench/lib/model-utils";
import { useConfigStore, type AiConfig } from "@workbench/stores/use-config-store";
import { digest, type Results, type Target } from "./production-cost-query";
import { yuan } from "./production-cost-data";
import { restoreReservation, blockBatch, reservationRevision, reservationStatus, subscribeReservations,
    unlinkReservation, type BudgetSpec } from "./production-cost-reservation";
import { BudgetError, listBatches, releaseBatch, reserveBatch, sameSpec, serverQuote, type Batch, type Quote } from "./production-cost-server";

type Props = {
    session: CanvasSession;
    snapshot: CanvasSessionSnapshot;
    config: AiConfig;
    list: Target[];
    selected: Target[];
    rows: Results[number]["rows"];
    budget: number | null;
    approved: boolean;
    reviewTime?: number;
    reviewVersion?: string;
    busy: boolean;
};

const format = (time: number) => new Date(time).toLocaleTimeString();
const label = (spec: BudgetSpec) => [
    spec.model, spec.billing?.startsWith("count@") ? "按条" : spec.billing ? "按秒" : "", spec.seconds + " 秒", spec.resolution, spec.ratio,
    spec.start_image ? spec.end_image ? "首尾帧" : "首帧" : "图 " + (spec.images ?? 0),
    "视频 " + (spec.videos ?? 0), "音频 " + (spec.audios ?? 0),
    (spec.audio ?? spec.generate_audio) === undefined ? "" : (spec.audio ?? spec.generate_audio) ? "生成声音" : "静音",
].filter(Boolean).join(" · ");

export function ServerBudget(props: Props) {
    const { session, config, list, selected } = props;
    const accounts = new Map<string, string>();
    for (const channel of config.channels) {
        if (!isCgerUrl(channel.baseUrl)) continue;
        for (const group of channel.groups) {
            const key = group.apiKey?.trim();
            if (key) accounts.set(digest(key), key);
        }
    }
    const preferred = selected[0]?.run.account;
    const [chosen, choose] = useState("");
    const account = accounts.has(chosen) ? chosen : accounts.has(preferred) ? preferred : [...accounts.keys()][0];
    const project = session.projectId;
    useSyncExternalStore(subscribeReservations, reservationRevision);
    return <details className="sb-cost-import">
        <summary>中转站锁价与跨设备预留</summary>
        <div className="sb-cost-preview">
            <p>按密钥整批预留，保留 30 分钟。预留会占用余额，过期或释放后返还未用金额。生成时须另行确认。</p>
            {list.map(t => {
                const { label, value } = reservationStatus(project, t.run.version, t.key);
                if (!label) return null;
                return <div className="sb-row" key={t.run.version}>
                    <strong>{t.label} · {label}</strong>
                    {value && <span>{value.reservationId.slice(-8)} · {yuan(value.amountMilli)} · {format(value.expiresAt)} 到期</span>}
                    <button disabled={props.busy} onClick={() => {
                        if (session.signal.aborted || useConfigStore.getState().config !== config) return;
                        if (window.confirm("解除「" + t.label + "」的关联后，普通生成会另行扣款。请先核对原订单和预留状态。确认解除？"))
                            unlinkReservation(project, t.run.version);
                    }}>解除关联</button>
                </div>;
            })}
            {account ? <>
                <label>付款组<select value={account} onChange={e => choose(e.target.value)}>
                    {[...accounts.keys()].map(id => <option key={id} value={id}>付款组 {id.slice(0, 6)}</option>)}
                </select></label>
                <Remote key={project + ":" + account} {...props} account={account} apiKey={accounts.get(account)!} />
            </> : <p>请先配置 CGER 密钥。</p>}
        </div>
    </details>;
}

function Remote({ session, snapshot, config, list, selected, rows, budget, approved, reviewTime, reviewVersion, busy, account, apiKey }: Props & {
    account: string;
    apiKey: string;
}) {
    const project = session.projectId;
    const prefix = "p" + digest(project).slice(0, 12) + ".";
    const pendingKey = "cger-budget-pending:" + account;
    const [message, report] = useState("");
    const [loading, setLoading] = useState(false);
    const [quoted, setQuote] = useState<{ data: Quote; version?: string }>();
    const [batches, setBatches] = useState<Batch[]>([]);
    const [balance, setBalance] = useState<number>();
    const [now, tick] = useState(Date.now);
    const active = useRef<AbortController | undefined>(undefined);
    useEffect(() => () => active.current?.abort(), []);
    useEffect(() => {
        const timer = window.setInterval(() => tick(Date.now()), 1000);
        return () => window.clearInterval(timer);
    }, []);
    let pending: string | null;
    try {
        pending = localStorage.getItem(pendingKey);
    } catch {
        return <p role="alert">预留需要本机存储权限。请检查浏览器设置。</p>;
    }
    const quote = quoted?.version === reviewVersion && approved ? quoted?.data : undefined;
    const blocked = busy || loading;
    const single = selected.length > 0 && selected.every(t => t.run.account === account);
    const hasLink = () => selected.some(t => reservationStatus(project, t.run.version, t.key).label);
    const linked = hasLink();
    const canQuote = !linked && approved && single && selected.length <= 50 && rows.length === selected.length && rows.every(r => r.spec);
    const matches = quote && quote.items.every((r, i) => r.units === rows[i]?.price?.amount);
    const fresh = quote && now < quote.expiresAt && now < (reviewTime ?? 0) + 120000;
    const canReserve = canQuote && fresh && matches && !pending && budget !== null &&
        quote.total_units <= budget && quote.total_units <= quote.available_units;

    function valid() {
        return !session.signal.aborted && session.getSnapshot().revision === snapshot.revision &&
            useConfigStore.getState().config === config;
    }
    async function run(action: "quote" | "reserve" | "list" | "release", batch?: Batch) {
        if (active.current || blocked || !valid()) return;
        const controller = new AbortController();
        const signal = AbortSignal.any([session.signal, controller.signal]);
        const writing = action === "reserve" || action === "release";
        let requestId = "";
        active.current = controller;
        setLoading(true);
        report("");
        setQuote(undefined);
        try {
            if (action === "quote") {
                if (!canQuote || Date.now() >= (reviewTime ?? 0) + 120000) return;
                const data = await serverQuote(apiKey, rows.map(r => r.spec!), signal);
                if (!signal.aborted && valid()) setQuote({ data, version: reviewVersion });
                return;
            }
            if (action === "list") {
                const [pendingId, deadline] = pending?.split(":") ?? [];
                const result = await listBatches(apiKey, signal, pendingId);
                if (signal.aborted || !valid()) return;
                if (pending && !result.budgets.length) {
                    if (deadline && Number(deadline) <= result.serverTime && localStorage.getItem(pendingKey) === pending) {
                        localStorage.removeItem(pendingKey);
                        report("原报价已过期，未查到该请求。请重新核价后再确认预留。");
                    } else report("原请求暂未查到。请稍后再次核对，避免重复预留。");
                    return;
                }
                if (pending && localStorage.getItem(pendingKey) === pending) localStorage.removeItem(pendingKey);
                setBatches(result.budgets);
                setBalance(result.available);
                for (const b of result.budgets) {
                    if (b.state !== "active") blockBatch(b.id);
                    else blockBatch(b.id, b.items.filter(item => item.job).map(item => item.token));
                }
                report(pending ? "已查到原批次。再次查询可查看全部预留。" : "已查到此密钥的预留批次。");
                return;
            }
            if (action === "reserve" && canReserve && quote) {
                if (!window.confirm("确认预留 " + selected.length + " 项，共 " + yuan(quote.total_units) +
                    "？会占用付款组 " + account.slice(0, 6) + " 的余额，30 分钟后释放未用金额。")) return;
                if (!valid() || hasLink() || Date.now() >= Math.min(quote.expiresAt, (reviewTime ?? 0) + 120000) ||
                    localStorage.getItem(pendingKey)) return;
                requestId = prefix + crypto.randomUUID();
                localStorage.setItem(pendingKey, requestId + ":" + quote.expires);
                const result = await reserveBatch(apiKey, quote, requestId, signal);
                if (signal.aborted || !valid()) return;
                if (localStorage.getItem(pendingKey)?.startsWith(requestId + ":")) localStorage.removeItem(pendingKey);
                setBatches([result, ...batches.filter(b => b.id !== result.id)]);
                setBalance(result.available_units);
                report("已预留。请在批次中逐项选择镜头并关联。");
                return;
            }
            if (action === "release" && batch) {
                if (!window.confirm("确认释放批次 " + batch.id.slice(-8) + " 的全部未用项，共 " +
                    yuan(batch.remaining_units) + "？已转订单保留。")) return;
                if (!valid() || Date.now() >= batch.expiresAt) return;
                blockBatch(batch.id);
                setBatches(batches.filter(b => b.id !== batch.id));
                const result = await releaseBatch(apiKey, batch.id, signal);
                if (signal.aborted || !valid()) return;
                setBatches([result, ...batches.filter(b => b.id !== result.id)]);
                setBalance(result.available_units);
                report(result.state === "released" ? "已释放未用金额。" : "批次已结束，请核对状态。");
            }
        } catch (error) {
            if (signal.aborted) return;
            const known = error instanceof BudgetError && [400, 401, 402, 403, 404, 405, 409, 429].includes(error.status);
            if (known && requestId && localStorage.getItem(pendingKey)?.startsWith(requestId + ":")) localStorage.removeItem(pendingKey);
            report(known ? error.message : writing ? "结果未知，请查原批次，避免重复操作。" : "查询失败，请检查连接或服务版本。");
        } finally {
            if (active.current === controller) {
                active.current = undefined;
                setLoading(false);
                tick(Date.now());
            }
        }
    }
    return <>
        <div className="sb-row">
            <button disabled={blocked} onClick={() => run("list")}>{pending ? "查原预留" : "查询预留批次"}</button>
            <button disabled={blocked || !canQuote || !!pending} onClick={() => run("quote")}>查询服务端报价</button>
            {balance !== undefined && <span>最近可用 {yuan(balance)}</span>}
        </div>
        {pending && <p role="alert">有待核请求 {pending.split(":")[0].slice(-8)}，请先查原预留。</p>}
        {linked ? <small>所选版本已有预留关联，请先核对原批次。</small> : !canQuote && <small>新预留需选择同一付款组的 1 至 50 个版本，完成本机核价和预检确认。</small>}
        {loading && <span role="status">请求处理中…</span>}
        {message && <p role="alert">{message}</p>}
        {quote && <div className="sb-cost-summary">
            <strong>服务端报价 {yuan(quote.total_units)} · 可用 {yuan(quote.available_units)}</strong>
            <span>{!fresh ? "报价已过期，请重新核价" : !matches ? "价格有变化，请重新核价" :
                !canReserve ? "余额或预算不足" : "报价有效至 " + format(quote.expiresAt)}</span>
            {quote.items.map((row, index) => <span key={index}>{rows[index]?.label} · {label(row.spec)} · {yuan(row.units)}</span>)}
            <button disabled={!canReserve || blocked} onClick={() => run("reserve")}>确认预留整批</button>
        </div>}
        {batches.map(batch => {
            const usable = batch.state === "active" && batch.expiresAt > now;
            const state = batch.state === "active" ? usable ? "生效中" : "已过期" :
                { expired: "已过期", consumed: "已用完", released: "已释放" }[batch.state];
            return <details key={batch.id} className="sb-cost-import" open={usable}>
                <summary>{batch.id.slice(-8)} · {batch.request_id.startsWith(prefix) ? "本项目" : "其他来源"} · {state} · 已预留 {yuan(batch.total_units)} · 剩余 {yuan(usable ? batch.remaining_units : 0)}</summary>
                <div className="sb-cost-preview">
                    {usable && <div className="sb-row">
                        <span>{format(batch.expiresAt)} 到期</span>
                        <button disabled={blocked} onClick={() => run("release", batch)}>释放整批未用项</button>
                    </div>}
                    {batch.items.map(item => <div className="sb-cost-summary" key={item.index}>
                        <strong>第 {item.index + 1} 项 · {label(item.spec)} · {yuan(item.units)}</strong>
                        {item.job ? <span>已转订单 · {item.job.slice(-8)}</span> : usable ?
                            <LinkItem batch={batch} item={item} list={list.filter(t => t.run.account === account && !t.error)}
                                rows={rows} project={project} apiKey={apiKey} valid={valid} blocked={blocked} />
                            : <span>已失效</span>}
                    </div>)}
                </div>
            </details>;
        })}
    </>;
}

function LinkItem({ batch, item, list, rows, project, apiKey, valid, blocked }: {
    batch: Batch;
    item: Batch["items"][number];
    list: Target[];
    rows: Props["rows"];
    project: string;
    apiKey: string;
    valid: () => boolean;
    blocked: boolean;
}) {
    const [node, select] = useState("");
    const [checking, setChecking] = useState(false);
    const action = useRef<AbortController | undefined>(undefined);
    useEffect(() => () => action.current?.abort(), [rows, node, batch]);
    const [message, report] = useState("");
    const current = list.find(t => t.run.version === node);
    const row = rows.find(r => r.run.version === node);
    const compatible = current && row?.spec && sameSpec(row.spec, item.spec);
    const linked = list.find(t => reservationStatus(project, t.run.version, apiKey).value?.token === item.token);
    if (linked) return <span>已关联 {linked.label}</span>;
    async function connect() {
        if (!current || !compatible || blocked || action.current || !valid() || batch.expiresAt <= Date.now()) return;
        if (!window.confirm("将批次 " + batch.id.slice(-8) + " 第 " + (item.index + 1) + " 项 · " + yuan(item.units) +
            " 关联到「" + current.label + "」？生成时将使用此预留。")) return;
        const controller = new AbortController();
        action.current = controller;
        setChecking(true);
        try {
            await restoreReservation(project, node, apiKey, {
                reservationId: batch.id, token: item.token, spec: item.spec, amountMilli: item.units, expiresAt: batch.expiresAt,
            }, controller.signal, valid);
        } catch {
            if (!controller.signal.aborted) report("关联失败。请重新查原批次，核对密钥、规格、有效期和订单状态。");
        } finally {
            action.current = undefined;
            setChecking(false);
        }
    }
    return <>
        <div className="sb-row">
            <label>关联版本<select disabled={checking} value={current ? node : ""} onChange={e => { select(e.target.value); report(""); }}>
                <option value="">请选择</option>
                {list.map(t => <option key={t.run.version} value={t.run.version}>{t.label}</option>)}
            </select></label>
            <button disabled={blocked || checking || !compatible} onClick={connect}>确认关联</button>
        </div>
        {current && !compatible && <small>{row?.spec ? "版本规格不符" : "请勾选此版本并查询报价和余额，核对规格后关联。"}</small>}
        {message && <p role="alert">{message}</p>}
    </>;
}
