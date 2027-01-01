import { displayModelName } from "@workbench/lib/cger-catalog";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { useConfigStore } from "@workbench/stores/use-config-store";
import { ledgerStore, money, totals, yuan, type CostShot, type Ledger, type Order } from "./production-cost-data";
import { assetId, binding, digest, query, targets, type Results, type Target } from "./production-cost-query";
import { ServerBudget } from "./production-cost-server-ui";
import { BillImport } from "./production-bill-import";
import "./production-cost.css";

type Props = {
    session: CanvasSession;
    shots: CostShot[];
    selectedIds?: string[];
    onLocate?: (id: string) => void;
};
type Save = (next: Ledger) => Promise<boolean>;
// A local review is a short-lived comparison, never a price lock or a payment.
const reviewMs = 120_000;
const validReview = (time: number) => {
    const age = Date.now() - time;
    return age >= 0 && age < reviewMs;
};
type Review = { version: string; scope: string; results: Results; changes: Map<string, number>; checked: boolean; time: number };

export function ProductionCost(props: Props) {
    return <ProjectCost key={props.session.projectId} {...props} />;
}

function ProjectCost(props: Props) {
    const [ledger, setLedger] = useState<Ledger>();
    const [message, setMessage] = useState("");
    const [saving, setSaving] = useState(false);
    const project = props.session.projectId;
    const alive = useRef(false);
    const writing = useRef(false);
    useEffect(() => {
        alive.current = true;
        ledgerStore(project).then(value => {
            if (alive.current) setLedger(value);
        }).catch(() => setMessage("本机账本不可用，请检查存储权限。"));
        return () => { alive.current = false; };
    }, [project]);
    async function save(next: Ledger) {
        if (!ledger || writing.current || props.session.signal.aborted) return false;
        writing.current = true;
        setSaving(true);
        setMessage("");
        try {
            const current = await ledgerStore(project, { before: ledger, next });
            if (alive.current) setLedger(current);
            return true;
        } catch {
            if (alive.current) setMessage("未保存。请检查原单是否已登记、其他窗口是否已更新或本机存储是否可用。");
            return false;
        } finally {
            writing.current = false;
            if (alive.current) setSaving(false);
        }
    }
    const episodes = [...new Set(props.shots.map(s => s.episode))];
    const [episode, setEpisode] = useState(() => props.shots.find(s => s.videoIds.some(id => props.selectedIds?.includes(id)))?.episode ?? episodes[0]);
    const current = episodes.includes(episode) ? episode : episodes[0];
    const [page, setPage] = useState<"预算" | "结算">("预算");
    if (!ledger) return <p role="status">{message || "读取本机账本…"}</p>;
    if (current === undefined) return <p>请先建立镜头和视频版本。</p>;
    const shots = props.shots.filter(s => s.episode === current);
    const args = { ...props, shots, episode: current, ledger, save };
    return <div className="sb-cost">
        <div className="sb-row">
            <label>集号<select value={current} onChange={e => setEpisode(e.target.value)}>
                {episodes.map(id => <option key={id} value={id}>{id || "未分集"}</option>)}
            </select></label>
            {(["预算", "结算"] as const).map(item => <button key={item} aria-pressed={item === page} onClick={() => setPage(item)}>{item}</button>)}
        </div>
        {message && <p role="alert">{message}</p>}
        <fieldset disabled={saving}>
            {page === "预算" ? <Budget key={current} {...args} /> : <Settlement key={current} {...args} />}
        </fieldset>
    </div>;
}

type Section = Props & { episode: string; ledger: Ledger; save: Save };
function Budget({ session, shots, selectedIds, ledger, episode, save, onLocate }: Section) {
    const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
    const config = useConfigStore(s => s.config);
    const list = useMemo(() => targets(snapshot, config, shots), [snapshot, config, shots]);
    const [ids, setIds] = useState(() => new Set(selectedIds));
    const selected = list.filter(t => ids.has(t.run.version));
    const saved = new Map(ledger.budgets).get(episode) ?? "";
    const [input, setInput] = useState(saved);
    const [review, setReview] = useState<Review>();
    const [busy, setBusy] = useState(false);
    const [status, setStatus] = useState("");
    const [approved, setApproved] = useState(false);
    const active = useRef<AbortController | undefined>(undefined);
    const scope = digest(JSON.stringify([session.projectId, snapshot.revision, episode, input, saved, selected.map(t => [t.run, t.error, t.cfg])]));
    useEffect(() => {
        setReview(undefined);
        setApproved(false);
        setStatus("");
        setBusy(false);
        return () => { active.current?.abort(); active.current = undefined; };
    }, [scope]);
    const current = review?.scope === scope ? review : undefined;
    const expire = () => {
        setReview(undefined);
        setApproved(false);
        setStatus("本机报价已过期，请重新查询并复核。");
    };
    useEffect(() => {
        if (!current) return;
        const onResume = () => { if (!validReview(current.time)) expire(); };
        const timer = window.setTimeout(expire, Math.max(0, current.time + reviewMs - Date.now()));
        document.addEventListener("visibilitychange", onResume);
        return () => {
            window.clearTimeout(timer);
            document.removeEventListener("visibilitychange", onResume);
        };
    }, [current]);
    const budget = money(input);
    const previous = new Map(ledger.previous);
    const rows = current?.results.flatMap(g => g.rows) ?? [];
    const byVersion = new Map(rows.map(row => [row.run.version, row]));
    const unknown = rows.filter(r => !r.price).length;
    const sum = rows.reduce((value, r) => value + (r.price?.amount ?? 0), 0);
    const ready = current && Number.isSafeInteger(sum) && !unknown && budget !== null && input === saved && sum <= budget &&
        current.results.every(g => !g.problem && g.balance !== null && g.amount <= g.balance);
    async function check() {
        const controller = new AbortController();
        active.current = controller;
        setBusy(true);
        setApproved(false);
        setReview(undefined);
        setStatus("");
        const signal = AbortSignal.any([controller.signal, session.signal]);
        try {
            const results = await query(snapshot, selected, signal);
            if (signal.aborted || session.getSnapshot().revision !== snapshot.revision || useConfigStore.getState().config !== config) {
                if (!signal.aborted) setStatus("画布或模型已变化，请重新核价。");
                return;
            }
            const changes = new Map(current?.changes);
            const next = new Map(previous);
            for (const row of results.flatMap(g => g.rows)) {
                if (!row.price) continue;
                const id = digest(JSON.stringify([episode, row.run.version, row.run.account, row.run.model]));
                const prior = previous.get(id);
                if (prior !== undefined && prior !== row.price.amount) changes.set(row.run.version, prior);
                next.set(id, row.price.amount);
            }
            if (!await save({ ...ledger, previous: [...next] }) || signal.aborted) return;
            const version = digest(JSON.stringify([scope, results]));
            const same = current && validReview(current.time) && current.version === version;
            setReview({ scope, version, results, changes, time: Date.now(), checked: !!same });
            if (current && !same) setStatus(!validReview(current.time) ? "上次报价已过期，请再次核价。" : "价格、余额或限制有变化，请核对后重新复核。");
        } catch {
            if (!signal.aborted) setStatus("查询中断，请重新核价。");
        } finally {
            if (active.current === controller) setBusy(false);
        }
    }
    function saveBudget() {
        const budgets = new Map(ledger.budgets);
        if (input) budgets.set(episode, input);
        else budgets.delete(episode);
        void save({ ...ledger, budgets: [...budgets] });
    }
    return <>
        <div className="sb-row">
            <label>本集单批上限 ¥<input inputMode="decimal" value={input} placeholder="未设置" onChange={e => setInput(e.target.value.trim())} /></label>
            <button disabled={busy || input === saved || (!!input && budget === null)} onClick={saveBudget}>保存预算</button>
            {input && budget === null && <span role="alert">请输入最多三位小数的金额</span>}
            {input !== saved && <span>待保存</span>}
        </div>
        <p>仅查询所选版本的 CGER 目录和可用余额。各付款组独立核对，预算按本次合计检查。预检不下单、不冻结余额。</p>
        <div className="sb-row">
            <button disabled={busy} onClick={() => setIds(new Set(list.map(t => t.run.version)))}>全选本集</button>
            <button disabled={busy} onClick={() => setIds(new Set())}>清空</button>
            <span>已选 {selected.length} 个版本</span>
            <button className="primary" disabled={busy || !selected.length} onClick={check}>
                {busy ? "查询中…" : current ? "重新核价并复核" : "查询报价和余额"}
            </button>
        </div>
        {status && <p role="alert">{status}</p>}
        {current && <div className="sb-cost-summary">
            <strong>本批已知预估 {yuan(sum)} · 未知 {unknown} 项</strong>
            <span>{budget === null ? "预算待设置" : sum > budget ? "超出预算 " + yuan(sum - budget) : unknown ? "预算待核" : "预算余量 " + yuan(budget - sum)}</span>
            <span>本机报价 {current.version.slice(0, 8)} · 2 分钟内有效</span>
            <span>{new Date(current.time).toLocaleTimeString()} · {ready ? approved ? "本次预检已确认" : current.checked ? "两次核价一致，待确认" : "请再次核价" : "预检未通过"}</span>
            {ready && current.checked && <button disabled={busy || approved} onClick={() => { if (!validReview(current.time)) return expire(); setApproved(true); setStatus("已确认本次预检。下单前仍需单独确认。"); }}>确认本次预检</button>}
        </div>}
        {current?.results.map(g => <div key={g.account} className="sb-row">
            <strong>{g.group}</strong><span>已知 {yuan(g.amount)} · 可用 {yuan(g.balance)}</span>
            <span>{g.problem || (g.balance === null ? "余额待核" : g.amount > g.balance ? "余额不足 " + yuan(g.amount - g.balance) : g.rows.some(r => !r.price) ? "待核" : "余额足够")}</span>
        </div>)}
        <ServerBudget session={session} snapshot={snapshot} config={config} list={list} selected={selected} rows={rows}
            budget={budget} approved={!!(approved && ready && current?.checked)} reviewTime={current?.time}
            reviewVersion={current?.version} busy={busy} />
        {list.map((t, i) => {
            const id = t.run.version;
            const row = byVersion.get(id);
            const prior = current?.changes.get(id);
            return <div className="sb-cost-line" key={i}>
                <label><input type="checkbox" disabled={busy} checked={ids.has(id)} onChange={e => {
                    const next = new Set(ids);
                    if (e.target.checked) next.add(id);
                    else next.delete(id);
                    setIds(next);
                }} />{t.label}</label>
                <span>{t.group} · {t.found?.model ? displayModelName(t.found.model) : t.run.model || "模型待核"} · {row?.details || t.run.seconds + " 秒"}</span>
                <strong>{row ? yuan(row.price?.amount) : "待查询"}</strong>
                {onLocate && <button onClick={() => onLocate(id)}>定位</button>}
                <small>{t.error || row?.error || row?.price?.unit} {row?.warnings}
                    {prior !== undefined && " · 上次 " + yuan(prior) + "，差额 " + yuan((row?.price?.amount ?? 0) - prior)}</small>
            </div>;
        })}
    </>;
}

function Settlement({ session, ledger, episode, shots, save }: Section) {
    const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
    const config = useConfigStore(s => s.config);
    const list = targets(snapshot, config, shots);
    const orders = ledger.orders.filter(row => row.episode === episode);
    const moved = ledger.orders.some(o => o.episode !== episode && shots.some(s => s.id === o.shot));
    const adopted = new Map(shots.filter(s => s.adoptedId).map(s => [s.id, assetId(snapshot.nodes.find(n => n.id === s.adoptedId))]));
    const audit = digest(episode) + ":" + digest(JSON.stringify([Array.from(adopted), orders, list.map(t => [t.run.version, t.run.asset, t.run.account])]));
    const complete = !moved && ledger.checked.includes(audit);
    const sum = totals(orders, adopted, complete);
    const [edit, setEdit] = useState<Order>();
    const [version, setVersion] = useState(() => list.find(t => t.run.asset)?.run.version ?? list[0]?.run.version);
    const target = list.find(t => t.run.version === version) ?? list[0];
    const names = new Map(shots.map(s => [s.id, s.label]));
    const groups = new Map<string, { label: string; orders: Order[] }>();
    for (const order of orders) {
        const label = [order.model, order.seconds + " 秒", order.resolution.toLowerCase(), order.ratio, order.reference].join(" · ");
        const group = JSON.stringify([label, order.account]);
        const entry = groups.get(group) ?? { label: label + " · 付款组 " + order.account.slice(0, 6), orders: [] };
        entry.orders.push(order);
        groups.set(group, entry);
    }
    const valid = !moved && orders.length > 0 && !sum.pending && sum.matched === adopted.size && orders.every(o => names.has(o.shot) && list.some(t => t.run.account === o.account));
    return <>
        <p>按中转站原订单和实际结算手工登记。每笔重试独立录入，退款按同一原单修订。账本仅保存在本机。</p>
        <div className="sb-cost-summary">
            <strong>已核净支出 {yuan(sum.net)} · 采用 {adopted.size} 镜 · 已对单 {sum.matched} 镜</strong>
            <span>失败净支出 {yuan(sum.failed)} · 未采用净支出 {yuan(sum.unused)} · 已退 {yuan(sum.refunded)}</span>
            <span>待核 {sum.pending} 单 · 每条采用镜头成本 {sum.average === null ? "待统计" : yuan(sum.average)}</span>
        </div>
        <label><input type="checkbox" checked={complete} disabled={!valid} onChange={e => {
            void save({ ...ledger, checked: [...ledger.checked.filter(id => !id.startsWith(digest(episode) + ":")), ...(e.target.checked ? [audit] : [])] });
        }} />已核对本集全部付款组、原单、重试、退款和采用版本</label>
        {moved && <p role="alert">有原单在其他集登记，请核对原镜头集号和账单归属。</p>}
        {!valid && <p>请补齐待核订单、付款组和已采用版本的原单。采用版本需有本机素材标识。</p>}
        {[...groups].map(([name, { orders: group, label }]) => {
            const adoptedCount = new Set(group.filter(o => !o.failed && !!o.asset && adopted.get(o.shot) === o.asset).map(o => o.shot)).size;
            const costs = totals(group, adopted, false);
            return <div key={name} className="sb-cost-line">
                <strong>{label}</strong><span>{group.length} 单 · 采用 {adoptedCount} 镜</span>
                <span>{costs.pending ? "待核" : "净支出 " + yuan(costs.net)}</span>
                <small>{sum.average !== null && adoptedCount > 0 && "本组每条采用成本 " + yuan(Math.round(costs.net / adoptedCount))}</small>
            </div>;
        })}
        <BillImport list={list} episode={episode} ledger={ledger} save={save} />
        {orders.map(o => <div key={o.order} className="sb-cost-line">
            <strong>{names.get(o.shot) || "原镜头已移除"} · 单号指纹 {o.order.slice(0, 8)}</strong>
            <span>{o.evidence} · {o.failed ? "失败" : o.asset && adopted.get(o.shot) === o.asset ? "已采用" : "未采用"}</span>
            <span>实扣 {yuan(o.charge)} · 退款 {yuan(o.refund)} · {o.confirmed ? "已核" : "待核"}</span>
            <button onClick={() => setEdit(o)}>修订结算</button>
        </div>)}
        {edit ? <button onClick={() => setEdit(undefined)}>取消修订</button> : <label>关联视频版本<select value={target?.run.version} onChange={e => setVersion(e.target.value)}>
            {list.map((t, i) => <option value={t.run.version} key={i}>{t.label} · {t.group}</option>)}
        </select></label>}
        {(edit || target) && <OrderForm key={edit?.order || binding(target!)} target={target} edit={edit} ledger={ledger}
            episode={episode} save={save} close={() => setEdit(undefined)} />}
    </>;
}

function OrderForm({ target, edit, ledger, episode, save, close }: {
    target?: Target; edit?: Order; ledger: Ledger; episode: string; save: Save; close: () => void;
}) {
    const run = edit ?? target!.run;
    const [error, setError] = useState("");
    const [failed, setFailed] = useState(edit?.failed || false);
    const [proof, setProof] = useState("");
    const current = edit ? digest(JSON.stringify(edit)) : binding(target!);
    const [source, setSource] = useState(edit?.evidence ?? "中转站账单");
    async function submit(e: FormEvent<HTMLFormElement>) {
        e.preventDefault();
        const form = e.currentTarget;
        const data = new FormData(form);
        const read = (name: string) => String(data.get(name) || "").trim();
        const order = read("order");
        const charge = money(read("charge"));
        const refund = money(read("refund"));
        const confirmed = data.has("confirmed");
        if (confirmed && proof !== current) {
            setProof("");
            return setError("版本或规格已变化，请重新核对。");
        }
        const model = read("model");
        const seconds = Number(read("seconds"));
        const resolution = read("resolution");
        const ratio = read("ratio");
        const reference = read("reference");
        if (!run.account || (!edit && !/^[\w.-]{4,128}$/.test(order))) return setError("请核对付款组和原单号。");
        if (!/^[\w.-]{1,160}$/.test(model) || !Number.isInteger(seconds) || seconds < 1 || !resolution || !ratio || !reference)
            return setError("请完整核对实际模型、时长、分辨率、画幅和参考类型。");
        if ((read("charge") && charge === null) || (read("refund") && refund === null) ||
            (charge !== null && refund !== null && refund > charge)) return setError("金额最多三位小数，退款不能超过实扣。");
        if (confirmed && (charge === null || refund === null || source === "待核")) return setError("请核对账单与退款金额。无退款请填 0。");
        const id = edit?.order ?? digest(order);
        if (!edit && ledger.orders.some(o => o.order === id)) return setError("原单已登记，请修订原记录。");
        if (!failed && run.asset && ledger.orders.some(o => o.asset === run.asset && o.order !== id))
            return setError("这个成片已绑定另一笔原单，请核对版本或修订原记录。");
        const row: Order = { ...run, episode, order: id, evidence: source, failed, charge, refund, confirmed,
            model, seconds, resolution, ratio, reference, asset: failed ? "" : run.asset };
        const orders = edit ? ledger.orders.map(o => o.order === id ? row : o) : [...ledger.orders, row];
        const checked = ledger.checked.filter(key => !key.startsWith(digest(episode) + ":"));
        if (await save({ ...ledger, orders, checked })) {
            form.reset();
            setProof("");
            setFailed(false);
            setError("");
            close();
        }
    }
    const field = (n?: number | null) => n == null ? "" : String(n / 1000);
    return <form onSubmit={submit} className="sb-cost-form" onChange={e => {
        if ((e.target as HTMLInputElement).name !== "confirmed") setProof("");
    }}>
        <strong>{edit ? "修订原单 " + edit.order.slice(0, 8) : "录入原单"} · 付款组 {run.account.slice(0, 6) || "待绑定"}</strong>
        {!edit && <label>原单号<input name="order" required autoComplete="off" placeholder="仅保存指纹" /></label>}
        <label>来源<select value={source} onChange={e => setSource(e.target.value)}>
            <option>中转站账单</option><option>退款流水与原单</option><option>待核</option>
        </select></label>
        <label>模型<input name="model" defaultValue={run.model} required /></label>
        <label>秒数<input name="seconds" type="number" min="1" defaultValue={run.seconds} required /></label>
        <label>分辨率<input name="resolution" defaultValue={run.resolution} pattern="[0-9]{3,4}[pP]|[1248][Kk]" required /></label>
        <label>画幅<input name="ratio" defaultValue={run.ratio} pattern="[0-9]+:[0-9]+|auto|adaptive" required /></label>
        <label>参考<select name="reference" defaultValue={run.reference} required>
            <option value="">请选择</option>
            {["纯文本", "图", "视频", "音频", "图+视频", "图+音频", "视频+音频", "图+视频+音频"].map(v => <option key={v}>{v}</option>)}
        </select></label>
        <label>实扣 ¥<input name="charge" defaultValue={field(edit?.charge)} inputMode="decimal" placeholder="未知" /></label>
        <label>退款 ¥<input name="refund" defaultValue={field(edit?.refund)} inputMode="decimal" placeholder="未知" /></label>
        <label><input type="checkbox" checked={failed} onChange={e => setFailed(e.target.checked)} />失败订单</label>
        <label><input name="confirmed" type="checkbox" checked={proof === current} onChange={e => setProof(e.target.checked ? current : "")} />已核实原单、付款组、版本与最终结算</label>
        {error && <span role="alert">{error}</span>}
        <button type="submit" disabled={!run.account}>保存原单</button>
    </form>;
}
