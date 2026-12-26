import { useVideoProgress, videoProgressKey } from "@workbench/stores/canvas/use-video-progress";
import { useEffect, useMemo, useState, lazy, Suspense } from "react";
import {
    ClipboardList,
    ArrowDown,
    PanelsTopLeft,
    ArrowUp,
    Clapperboard,
    CopyPlus,
    Film,
    Image as Photo,
    ListVideo,
    AudioLines,
    Scissors,
    Search,
    SplitSquareHorizontal,
    X,
} from "lucide-react";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { loadImagePreview } from "@workbench/services/image-storage";
import { CanvasDialog } from "../canvas-dialog";
import { Compare } from "./compare";
import { addShots, availableMedia, branch, imageToVideo, lastShot, markedRefs, parseShots, shotName, type Media } from "./graph";
import "./shots.css";
import { DramaStudio } from "./drama-studio";

const Production = lazy(() => import("./production"));
type Tab = "production" | "drama" | "list" | "build" | "compare";
type Params = {
    session: CanvasSession;
    recoverOrderOnly: (nodeId: string) => Promise<unknown>;
    center: () => { x: number; y: number };
    start: Tab | "auto";
    close: () => void;
    locate: (id: string) => void;
    append: (ids: string[]) => void;
};
const sample =
    "雨夜，女孩在站台收起伞 | 缓慢推进，女孩转头望向车灯 | 6\n末班车驶过空站台 | 横移跟拍，车窗倒影滑过 | 5\n女孩把车票折好放进口袋 | 手部近景，焦点移到车票 | 4";
function Thumb({ item }: { item?: Media }) {
    const [src, show] = useState("");
    useEffect(() => {
        let alive = true;
        show("");
        if (item?.storageKey)
            void loadImagePreview(item.storageKey)
                .then((url) => {
                    if (alive && url) show(url);
                })
                .catch(() => {});
        return () => {
            alive = false;
        };
    }, [item?.storageKey]);
    return (
        <span className="sb-thumb">
            {src ? (
                <img src={src} alt="" />
            ) : item?.kind === "image" ? (
                <Photo />
            ) : item?.kind === "audio" ? (
                <AudioLines />
            ) : (
                <Film />
            )}
        </span>
    );
}

function useDraft(project: string) {
    const key = "cger:shot-draft:" + project;
    const [draft, write] = useState<string>(() => {
        try {
            return sessionStorage.getItem(key) || "";
        } catch {
            return "";
        }
    });
    function save(s: string) {
        write(s);
        try {
            if (s) sessionStorage.setItem(key, s);
            else sessionStorage.removeItem(key);
        } catch {
            /* retain in memory */
        }
    }
    return [draft, save] as const;
}

export function Shots({ session, center, start, close, locate, append, recoverOrderOnly }: Params) {
    const { nodes, connections, selection } = session.getSnapshot();
    const progress = useVideoProgress();
    const imagesAndAudio = useMemo(() => availableMedia(nodes), [nodes]);
    const versions = useMemo(() => availableMedia(nodes, true), [nodes]);
    const ready = new Map(imagesAndAudio.map((item) => [item.node.id, item]));
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const upstream = new Map<string, string[]>();
    for (const c of connections) {
        const source = upstream.get(c.toNodeId) || [];
        source.push(c.fromNodeId);
        upstream.set(c.toNodeId, source);
    }
    const videos = nodes.filter((n) => n.type === "video");
    const [tab, change] = useState<Tab>(start === "auto" ? (videos.length ? "list" : "build") : start);
    const [q, search] = useState("");
    const [onlyReady, filter] = useState(false);
    const [refSearch, findRef] = useState("");
    const [picked, pick] = useState<string[]>([]);
    const [problem, report] = useState("");
    const [raw, write] = useDraft(session.projectId);
    const [ratio, aspect] = useState("9:16");
    const [seconds, time] = useState("6");
    const [style, describe] = useState("按镜头描述生成单幅画面。");
    const [refs, select] = useState<string[]>([]);
    const selected = selection.nodeIds.filter((id) => ready.has(id));
    const sources = refs.flatMap((id) => ready.get(id) ?? []);
    const numbered = markedRefs(sources);
    const parsed = useMemo(() => parseShots(raw, seconds), [raw, seconds]);
    const issues = parsed.filter((s) => s.problem);
    const total = parsed.reduce((sum, s) => sum + (s.problem ? 0 : Number(s.seconds)), 0);
    const last = lastShot(nodes);
    const ordered = picked.flatMap((id) => {
        const m = ready.get(id);
        return m?.kind === "video" ? [m] : [];
    });
    function toggle(id: string) {
        pick((before) => (before.includes(id) ? before.filter((x) => x !== id) : [...before, id]));
    }
    function move(i: number, delta: number) {
        const ids = ordered.map((m) => m.key);
        ids.splice(i + delta, 0, ...ids.splice(i, 1));
        pick(ids);
    }
    function run(action: () => string) {
        try {
            const id = action();
            locate(id);
            return true;
        } catch (e) {
            report(e instanceof Error ? e.message : "操作未完成，请检查素材是否可用。");
            return false;
        }
    }
    function variant(id: string) {
        run(() => branch(session, id));
    }
    const child = (id: string, kind: string) => (upstream.get(id) || []).map((x) => byId.get(x)).find((n) => n?.type === kind);
    const rows = videos
        .map((video, index) => {
            const image = child(video.id, "image");
            const text = image && child(image.id, "text");
            const media = ready.get(video.id);
            const desc =
                text?.metadata?.content ||
                video.metadata?.prompt ||
                video.metadata?.composerContent?.replace(/@\[node:[^\]]+\]/g, "") ||
                "";
            const phase = progress.get(videoProgressKey(session.projectId, video.id));
            const state =
                video.metadata?.status === "loading"
                    ? phase?.label ?? "生成中"
                    : video.metadata?.status === "error"
                      ? (video.metadata.webVideoTask ? "待查原单" : "生成失败")
                      : video.metadata?.webVideoTask?.paused
                        ? "已暂停查询"
                        : media
                        ? "可剪辑"
                        : image && !ready.get(image.id)
                          ? "待出图"
                          : "待生成";
            return { video, index, image, desc, state, media };
        })
        .filter(
            (r) =>
                (!onlyReady || r.media) &&
                [r.video.title, r.desc, r.state, r.video.metadata?.model].join(" ").toLowerCase().includes(q.trim().toLowerCase()),
        );
    const usable = rows.filter((r) => r.media).map((r) => r.video.id);
    const available = imagesAndAudio.filter((m) => m.title.toLowerCase().includes(refSearch.trim().toLowerCase()));
    return (
        <CanvasDialog title="分镜表" width={1080} open onClose={close}>
            <div
                className="sb-panel"
                data-canvas-no-zoom
                onKeyDown={(e) => {
                    if (e.key !== "Escape") e.stopPropagation();
                }}
            >
                <div className="sb-row sb-tabs">
                    {(
                        [
                            ["list", ListVideo, "镜头清单"],
                            ["production", ClipboardList, "制作工作单"],
                            ["build", Clapperboard, "批量分镜"],
                            ["drama", PanelsTopLeft, "短剧制作"],
                            ["compare", SplitSquareHorizontal, "素材对比"],
                        ] as const
                    ).map(([id, Icon, title]) => (
                        <button
                            key={id}
                            aria-pressed={tab === id}
                            onClick={() => {
                                report("");
                                change(id);
                            }}
                        >
                            <Icon />
                            {title}
                        </button>
                    ))}
                    <div className="grow" />
                    <span className="sb-hint">
                        {videos.length} 个视频节点 · {imagesAndAudio.filter((m) => m.kind === "video").length} 个可剪辑
                    </span>
                </div>
                {problem && (
                    <div className="sb-error" role="alert">
                        {problem}
                    </div>
                )}
                {tab === "production" && (
                    <Suspense fallback={<p role="status">正在读取制作工作单…</p>}>
                        <Production session={session} locate={locate} append={append} recoverOrderOnly={recoverOrderOnly}
                            initial={picked.length ? picked : selected} close={close} compare={() => change("compare")} />
                    </Suspense>
                )}
                {tab === "drama" && <DramaStudio key={session.projectId} session={session} locate={locate} center={center} append={append} />}
                {tab === "build" && (
                    <>
                        <div className="sb-build">
                            <div>
                                <div className="sb-row">
                                    <b>一行一个镜头</b>
                                    <span className="grow" />
                                    <button disabled={!!raw.trim()} onClick={() => write(sample)}>
                                        填入示例
                                    </button>
                                </div>
                                <p className="sb-hint">直接粘贴描述，或从表格复制三列「画面、运镜、秒数」。也可用 | 分隔。</p>
                                <textarea
                                    autoFocus
                                    aria-label="分镜内容"
                                    rows={6}
                                    value={raw}
                                    onChange={(e) => write(e.target.value)}
                                    placeholder={sample}
                                />
                                <div className="sb-row sb-tools">
                                    <label>
                                        画幅{" "}
                                        <select aria-label="画幅" value={ratio} onChange={(e) => aspect(e.target.value)}>
                                            <option value="9:16">竖屏 9:16</option>
                                            <option value="16:9">横屏 16:9</option>
                                            <option value="1:1">方形 1:1</option>
                                        </select>
                                    </label>
                                    <label>
                                        默认秒数{" "}
                                        <input
                                            aria-label="默认秒数"
                                            type="number"
                                            min={1}
                                            step={1}
                                            value={seconds}
                                            onChange={(e) => time(e.target.value)}
                                        />
                                    </label>
                                    <span className="sb-hint">可用秒数以模型为准</span>
                                </div>
                                <label>
                                    共用画面提示词
                                    <input
                                        className="sb-wide"
                                        type="text"
                                        value={style}
                                        onChange={(e) => describe(e.target.value)}
                                        placeholder="例如：@图片 1 是主角，@图片 2 是场景"
                                    />
                                </label>
                            </div>
                            <aside>
                                <div className="sb-row">
                                    <b>共用参考 · {sources.length}</b>
                                    <span className="grow" />
                                    {!!selected.length && <button onClick={() => select(selected)}>选用当前选区</button>}
                                    <button disabled={!refs.length} onClick={() => select([])}>
                                        取消全选
                                    </button>
                                </div>
                                <p className="sb-hint">
                                    图片接到每个分镜图，声音和视频接到每个视频节点。视频中的 @图片 1 是本镜分镜图。
                                </p>
                                <input
                                    className="sb-wide"
                                    aria-label="搜索参考素材"
                                    type="search"
                                    placeholder="搜索素材名称"
                                    value={refSearch}
                                    onChange={(e) => findRef(e.target.value)}
                                />
                                <div className="sb-ref-list">
                                    {available.map((m) => {
                                        const mark = numbered.find((r) => r.key === m.key);
                                        return (
                                            <button
                                                aria-pressed={!!mark}
                                                title={m.title}
                                                key={m.key}
                                                onClick={() =>
                                                    select((prev) => (mark ? prev.filter((x) => x !== m.key) : [...prev, m.key]))
                                                }
                                            >
                                                <Thumb item={m} />
                                                <span className="truncate grow">{m.title}</span>
                                                <b>{mark?.label || "+"}</b>
                                            </button>
                                        );
                                    })}
                                    {!available.length && (
                                        <p className="sb-hint">
                                            {refSearch
                                                ? "没有匹配的素材"
                                                : "先把角色图、场景图或参考音视频放到画布上，即可在这里复用。"}
                                        </p>
                                    )}
                                </div>
                            </aside>
                        </div>
                        {parsed.length > 0 && (
                            <div className="sb-preview">
                                <div>
                                    <b>编号</b>
                                    <b>画面</b>
                                    <b>视频提示词</b>
                                    <b>时长</b>
                                </div>
                                {parsed.map((s, i) => (
                                    <div key={s.line}>
                                        <span>{shotName(last + i + 1)}</span>
                                        {s.problem ? (
                                            <span className="sb-error" style={{ gridColumn: "span 3" }}>
                                                第 {s.line} 行 · {s.problem}
                                            </span>
                                        ) : (
                                            <>
                                                <span title={s.scene}>{s.scene}</span>
                                                <span title={s.motion}>{s.motion}</span>
                                                <span>{s.seconds}s</span>
                                            </>
                                        )}
                                    </div>
                                ))}
                            </div>
                        )}
                        <div className="sb-row sb-footer">
                            <span>{issues.length ? issues.length + " 行需要修正" : parsed.length + " 镜 · " + total + " 秒"}</span>
                            <span className="sb-hint">只创建节点和连线，不调用模型。整批可以一次撤销。</span>
                            <div className="grow" />
                            <button
                                className="primary"
                                disabled={!parsed.length || !!issues.length || sources.length !== refs.length}
                                onClick={() => {
                                    if (run(() => addShots(session, center(), parsed, ratio, style, sources))) write("");
                                }}
                            >
                                创建 {parsed.length} 组分镜
                            </button>
                        </div>
                    </>
                )}
                {tab === "compare" && (
                    <Compare
                        options={versions}
                        selected={selection.nodeIds}
                        locate={locate}
                        version={variant}
                        useImage={(m) => run(() => imageToVideo(session, m))}
                        picked={picked}
                        addVideo={toggle}
                    />
                )}
                {tab === "list" && (
                    <>
                        <div className="sb-row">
                            <Search size={16} />
                            <input
                                type="search"
                                className="grow"
                                aria-label="搜索镜头"
                                value={q}
                                onChange={(e) => search(e.target.value)}
                                placeholder="搜索镜头、画面、状态或模型"
                            />
                            <label>
                                <input type="checkbox" checked={onlyReady} onChange={(e) => filter(e.target.checked)} /> 仅可剪辑
                            </label>
                            <button
                                disabled={!usable.length}
                                onClick={() => pick((prev) => Array.from(new Set([...prev, ...usable])))}
                            >
                                选中筛选结果
                            </button>
                        </div>
                        <div className="sb-list">
                            {rows.map(({ video, index, image, desc, state, media }) => {
                                const order = picked.indexOf(video.id);
                                return (
                                    <div className="sb-row sb-take" key={video.id}>
                                        <button
                                            className="sb-order"
                                            disabled={!media}
                                            aria-label={"选片 " + (index + 1) + " " + video.title}
                                            aria-pressed={order !== -1}
                                            onClick={() => toggle(video.id)}
                                        >
                                            {order === -1 ? "+" : order + 1}
                                        </button>
                                        <Thumb item={media || (image ? ready.get(image.id) : undefined)} />
                                        <div className="sb-desc">
                                            <b className="block truncate">{video.title}</b>
                                            <span title={desc} className="block truncate sb-hint">
                                                {desc || "尚未填写镜头描述"}
                                            </span>
                                        </div>
                                        <span className="sb-hint">
                                            {video.metadata?.durationMs
                                                ? (video.metadata.durationMs / 1000).toFixed(1) + "s"
                                                : video.metadata?.seconds
                                                  ? video.metadata.seconds + "s"
                                                  : ""}
                                        </span>
                                        <span className={"sb-state " + (state === "可剪辑" ? "ok" : state === "生成失败" ? "failed" : "")}>
                                            {state}
                                        </span>
                                        {image && <button onClick={() => locate(image.id)}>分镜图</button>}
                                        <button onClick={() => locate(video.id)}>定位视频</button>
                                        <button onClick={() => variant(video.id)} title="复制连线和提示词，原片不动">
                                            <CopyPlus />
                                            另建版本
                                        </button>
                                    </div>
                                );
                            })}
                            {!rows.length && (
                                <div className="sb-empty">
                                    {videos.length ? (
                                        "没有匹配的镜头"
                                    ) : (
                                        <>
                                            <b>还没有视频节点</b>
                                            <button onClick={() => change("build")}>从多行镜头描述开始</button>
                                        </>
                                    )}
                                </div>
                            )}
                        </div>
                    </>
                )}
                {(tab === "list" || tab === "compare") && (
                    <div className="sb-row sb-footer">
                        <span>已选 {ordered.length} 段</span>
                        <div className="sb-queue">
                            {ordered.map((m, i) => (
                                <span key={m.key} className="sb-chip">
                                    <b>{i + 1}</b>
                                    <span title={m.title} className="truncate">
                                        {m.title}
                                    </span>
                                    <button aria-label={"前移片段 " + (i + 1)} disabled={!i} onClick={() => move(i, -1)}>
                                        <ArrowUp />
                                    </button>
                                    <button
                                        aria-label={"后移片段 " + (i + 1)}
                                        disabled={i === ordered.length - 1}
                                        onClick={() => move(i, 1)}
                                    >
                                        <ArrowDown />
                                    </button>
                                    <button aria-label={"取消片段 " + (i + 1)} onClick={() => toggle(m.key)}>
                                        <X />
                                    </button>
                                </span>
                            ))}
                        </div>
                        {ordered.length > 0 && <button onClick={() => pick([])}>清空选择</button>}
                        <button
                            className="primary"
                            disabled={!ordered.length}
                            onClick={() => append(ordered.map((item) => item.key))}
                        >
                            <Scissors />
                            按顺序追加到剪辑
                        </button>
                    </div>
                )}
            </div>
        </CanvasDialog>
    );
}
