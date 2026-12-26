import { useEffect, useState, useSyncExternalStore } from "react";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { acknowledgeReferences, branchReferenceVersion, establishBaselines, inspectReferences, type Impact } from "./production-refs";

type Props = { session: CanvasSession; selectedIds: string[]; onLocate: (id: string) => void };
const states = { changed: "参考有变化", unknown: "待核原件", same: "一致", new: "未设基准" };

function Row({ row, session, onLocate, run, pending }: {
    row: Impact;
    session: CanvasSession;
    onLocate: Props["onLocate"];
    run: (action: () => Promise<void>) => void;
    pending: boolean;
}) {
    const graph = session.getSnapshot();
    const [from, setFrom] = useState("");
    const [to, setTo] = useState("");
    const inputs = graph.connections.filter(c => c.toNodeId === row.id).map(c => c.fromNodeId);
    const options = row.sources.filter(s => inputs.includes(s.id) && ["image", "video", "audio"].includes(s.kind));
    const kind = options.find(s => s.id === from)?.kind;
    const alternatives = graph.nodes.filter(n => n.type === kind && n.id !== row.id && !inputs.includes(n.id) &&
        (n.metadata?.storageKey || n.metadata?.content?.startsWith("data:")));
    return <details open={row.state === "changed" || row.state === "unknown" || !!row.upstream?.length} className="rounded-lg border border-(--edge) p-3">
        <summary className="cursor-pointer break-all">
            <b>{row.title}</b> · {states[row.state]}{row.upstream?.length ? " · 上游待核" : ""}{row.locked && " · 已锁定"}
            {row.version && <span className="opacity-60"> · {row.version.slice(0, 10)}</span>}
        </summary>
        <div className="mt-2 grid gap-2">
            {row.upstream?.length ? <div>上游变化或待核 · {row.upstream.join("、")}</div> : null}
            {row.changes.map(c => <div key={c.order} className="break-all">
                {c.order} · {c.old} → {c.current}
            </div>)}
            {!row.changes.length && row.sources.map((s, i) => <div key={s.id}>{i + 1} · {s.title} · {s.digest?.slice(0, 10)}</div>)}
            {!row.sources.length && <div>当前无参考连线</div>}
            {row.state === "unknown" && <div>检查连线和本地原件。仅有外部链接时无法确认文件内容。</div>}
            {!row.locked && row.version && options.length > 0 && <div className="sb-row flex-wrap">
                <select aria-label="原参考" value={from} onChange={e => { setFrom(e.target.value); setTo(""); }}>
                    <option value="">沿用当前参考</option>
                    {options.map(s => <option key={s.id} value={s.id}>替换 {s.title}</option>)}
                </select>
                {from && <select aria-label="新参考" value={to} onChange={e => setTo(e.target.value)}>
                    <option value="">选择新参考</option>
                    {alternatives.map(n => <option key={n.id} value={n.id}>{n.title}</option>)}
                </select>}
            </div>}
            <div className="sb-row flex-wrap">
                <button type="button" onClick={() => onLocate(row.id)}>定位</button>
                {!row.locked && row.version && <>
                    {row.state !== "same" && <button type="button" disabled={pending}
                        onClick={() => run(() => acknowledgeReferences(session, row))}>确认当前基准</button>}
                    <button type="button" disabled={pending || !!from && !to} onClick={() => run(async () => {
                        const copy = await branchReferenceVersion(session, row, from ? { from, to } : undefined);
                        onLocate(copy);
                    })}>另建版本</button>
                </>}
            </div>
        </div>
    </details>;
}

export function ProductionImpact({ session, selectedIds, onLocate }: Props) {
    const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
    const [rows, setRows] = useState<Impact[]>([]);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState("");
    const [onlySelected, setOnlySelected] = useState(false);
    const [onlyChanges, setOnlyChanges] = useState(false);
    const [revision, setRevision] = useState(-1);
    useEffect(() => { setRevision(-1); setRows([]); }, [session]);
    const run = async (action?: () => Promise<void>) => {
        setPending(true);
        setError("");
        try {
            await action?.();
            const result = await inspectReferences(session);
            if (!session.signal.aborted) {
                setRows(result);
                setRevision(session.getSnapshot().revision);
            }
        } catch (e) {
            setError(e instanceof Error ? e.message : "核对失败，请重试。");
        } finally { setPending(false); }
    };
    const selected = new Set(selectedIds);
    const visible = rows.filter(r => (!onlySelected || selected.has(r.id) || r.sources.some(s => selected.has(s.id))) &&
        (!onlyChanges || r.state === "changed" || r.state === "unknown" || r.upstream?.length));
    const fresh = visible.filter(r => !r.locked && r.state === "new");
    return <section className="sb-panel grid gap-2">
        <div className="sb-row flex-wrap">
            <button type="button" disabled={pending} onClick={() => run()}>{pending ? "核对中…" : "核对参考"}</button>
            {revision === snapshot.revision && fresh.length > 0 && <button type="button" disabled={pending}
                onClick={() => run(() => establishBaselines(session, fresh))}>建立 {fresh.length} 项基准</button>}
            <label><input type="checkbox" checked={onlySelected} onChange={e => setOnlySelected(e.target.checked)}/>仅所选</label>
            <label><input type="checkbox" checked={onlyChanges} onChange={e => setOnlyChanges(e.target.checked)}/>仅变化和待核</label>
        </div>
        {error && <div role="alert">{error}</div>}
        {revision < 0 ? <p>首次核对后可保存参考基准。已有生成结果也会记录来源。</p>
            : revision !== snapshot.revision ? <p>画布已更新，请重新核对。</p>
            : <><p>{visible.length} 项 · {visible.filter(r => r.state === "changed" || r.upstream?.length).length} 项受影响 · {visible.filter(r => r.locked).length} 项锁定</p>
                {visible.map(r => <Row key={r.id + ":" + revision} row={r} session={session} run={run} pending={pending} onLocate={onLocate}/>)}</>}
    </section>;
}
