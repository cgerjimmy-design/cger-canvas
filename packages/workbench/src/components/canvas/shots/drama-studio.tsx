import { useMemo, useState, useSyncExternalStore } from "react";
import { BookOpen, ListChecks, ScanSearch, Clapperboard, Play, Wrench } from "lucide-react";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { Script } from "./drama-edit";
import { Preview } from "./drama-preview";
import { Kits } from "./drama-kits";
import { Toolbox } from "./drama-tools";
import { toast } from "sonner";
import { addShots, availableMedia } from "./graph";
import { audit, type Book } from "./drama";
import { Profiles } from "./drama-profiles";
import { useDrama } from "./drama-store";
import "./drama.css";
type Params = {
    session: CanvasSession;
    locate: (id: string) => void;
    center: () => { x: number; y: number };
    append: (ids: string[]) => void;
};
const tabs = [
    ["profiles", "档案与风格", BookOpen],
    ["script", "剧本拆解", Clapperboard],
    ["preview", "预演与接镜", Play],
    ["audit", "连戏检查", ListChecks],
    ["tools", "工作流工具箱", Wrench],
] as const;
export function DramaStudio({ session, locate, center, append }: Params) {
    const { book: b, status, change, reload } = useDrama(session.projectId);
    const [tab, go] = useState<(typeof tabs)[number][0]>("profiles");
    const graph = useSyncExternalStore(session.subscribe, session.getSnapshot);
    const media = useMemo(() => availableMedia(graph.nodes), [graph.nodes]);
    const results = useMemo(() => (b ? audit(b, graph, media) : []), [b, graph, media]);
    const built = new Map(results.map(({ record: r }) => [r.row, r.image]));
    const selected = graph.nodes
        .filter((n) => graph.selection.nodeIds.includes(n.id) && n.type === "text")
        .map((n) => n.metadata?.content)
        .filter(Boolean)
        .join("\n");
    const [only, filter] = useState(false);
    const [q, search] = useState("");
    const matches = results.filter(
        ({ record: r, node, warnings }) =>
            (!only || warnings.length) &&
            [node.title, r.scene, r.episode, r.place?.name, ...r.cast.map((c) => c.name), ...warnings].join(" ").includes(q.trim()),
    );
    if (!b) return <button onClick={reload}>{status}</button>;
    const edit = (patch: Partial<Book>) => change({ ...b, ...patch });
    return (
        <div className="dr-studio">
            <nav className="sb-row">
                {tabs.map(([id, label, Icon]) => (
                    <button key={id} aria-pressed={tab === id} onClick={() => go(id)}>
                        <Icon />
                        {label}
                    </button>
                ))}
                <div className="grow" />
                {status.includes("重试") ? (
                    <button onClick={reload}>{status}</button>
                ) : (
                    <span className="sb-hint" role="status">
                        {status}
                    </span>
                )}
            </nav>
            {tab === "profiles" && <Profiles records={results.map((x) => x.record)} b={b} edit={edit} media={media} />}
            {tab === "script" && <Script b={b} edit={edit} selected={selected} preview={() => go("preview")} />}
            {tab === "preview" && (
                <Preview
                    b={b}
                    edit={edit}
                    media={media}
                    built={built}
                    videos={new Map(results.map((x) => [x.record.row, x.node.id]))}
                    script={() => go("script")}
                    create={(shots) => {
                        if (b.rows.some((r) => built.has(r.id)) && !confirm("草稿中已有建过的镜头。保留原节点，另建一版全部镜头？")) return;
                        try {
                            const id = addShots(session, center(), shots, b.ratio, "", []);
                            locate(id);
                        } catch (e) {
                            toast.error(e instanceof Error ? e.message : "建镜未完成，请核对素材。");
                        }
                    }}
                />
            )}
            {tab === "tools" && (
                <>
                    <Kits b={b} edit={edit} session={session} locate={locate} center={center} />
                    <Toolbox b={b} edit={edit} media={media} results={results} session={session} append={append} />
                </>
            )}
            {tab === "audit" && (
                <>
                    <div className="sb-row">
                        <ScanSearch size={16} />
                        <strong>
                            {results.length} 镜 · {results.filter((r) => r.warnings.length).length} 镜需核对
                        </strong>
                        <div className="grow" />
                        <label>
                            <input type="checkbox" checked={only} onChange={(e) => filter(e.target.checked)} />
                            只看有变化
                        </label>
                        <input placeholder="搜索集数、人物、场景" value={q} onChange={(e) => search(e.target.value)} />
                    </div>
                    <p className="sb-hint">按建镜时的档案、提示词和连线核对本项目的短剧镜头。成片中的表演、穿帮和音色仍需播放确认。</p>
                    {!matches.length && (
                        <div className="sb-empty">{results.length ? "没有匹配的镜头" : "从短剧制作建立分镜后，这里会按集显示变化。"}</div>
                    )}
                    {matches.map(({ node, record: r, warnings }) => (
                        <div className="dr-card" key={node.id}>
                            <div className="sb-row">
                                <strong>{[r.episode, node.title, r.place?.name].filter(Boolean).join(" · ")}</strong>
                                <span className="sb-hint">{r.cast.map((c) => c.name).join("、")}</span>
                                <div className="grow" />
                                <button onClick={() => locate(node.id)}>定位镜头</button>
                            </div>
                            <p>{r.scene}</p>
                            <div className={warnings.length ? "dr-warning" : "sb-hint"}>{warnings.join(" · ") || "档案和连线一致"}</div>
                        </div>
                    ))}
                </>
            )}
        </div>
    );
}
