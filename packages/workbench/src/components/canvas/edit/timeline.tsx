import { useEffect, useMemo, useRef, useState } from "react";
import localforage from "localforage";
import {
    ArrowLeft,
    ArrowRight,
    AudioLines,
    Camera,
    ChevronLeft,
    ChevronRight,
    Film,
    Pause,
    Play,
    Plus,
    Redo2,
    Scissors,
    Trash2,
    Undo2,
} from "lucide-react";
import { CanvasDialog } from "../canvas-dialog";
import { isImeComposing } from "@workbench/lib/keyboard-event";
import { readNodeResource } from "@workbench/lib/canvas/node-registry";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { arrange, fresh, loadAsset, mono, stamp, wav, type Asset, type Clip, type Source } from "./media";
import { insertMedia, frameAt } from "./nodes";
import {RetakePanel,readRetake,spliceShot} from "./retake";
import { renderTimeline } from "./render";
import { separateVoice } from "./voice";
import { sendToJianying } from "./jianying";
import "./timeline.css";

const drafts = localforage.createInstance({ name: "cger-editor", storeName: "sequences" });
type Sequence = { clips: Clip[]; sources: Source[] };
type Props = { session: CanvasSession; start: { node?: string; time?: number; append?:string[] }; close: (focus?: string) => void };
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));
const identity = (src: Source) => src.id + "|" + (src.storageKey || src.url);
function mediaList(session: CanvasSession) {
    return session.getSnapshot().nodes.flatMap((node): Source[] => {
        const item = readNodeResource(node, "render");
        if (!item || (item.kind !== "video" && item.kind !== "audio") || !(item.storageKey || item.url)) return [];
        return [
            {
                id: node.id,
                kind: item.kind,
                title: node.title,
                storageKey: item.storageKey,
                url: item.storageKey ? undefined : item.url,
            },
        ];
    });
}
export function Timeline({ session, start, close }: Props) {
    const voicePanel = useRef<HTMLDivElement>(null);
    const pool = useRef(new Map<string, Asset>()).current;
    const [sources, setSources] = useState(() => mediaList(session));
    const [clips, setClips] = useState<Clip[]>([]);
    const [active, select] = useState("");
    const [position, setPosition] = useState(0);
    const [playing, setPlaying] = useState(false);
    const [unavailable, reportMissing] = useState(false);
    const [ready, setReady] = useState(false);
    const [busy, setBusy] = useState("正在载入时间线…");
    const [note, tell] = useState("");
    const [speech, setSpeech] = useState<{ blob: Blob; url: string; label: string; id: string }>();
    const [zoom, setZoom] = useState(84);
    const [past, history] = useState<Clip[][]>([]);
    const [future, forward] = useState<Clip[][]>([]);
    const [changeFolder, change] = useState(false);
    const player = useRef<HTMLVideoElement>(null);
    const overdubs = useRef(new Map<string, HTMLAudioElement>()).current;
    const job = useRef<AbortController | null>(null);
    const initial = useRef(start);
    const pieces = useMemo(() => arrange(clips, pool), [clips, pool]);
    const focus = pieces.find((c) => c.id === active) ?? pieces[0];
    const isVideo = focus?.media.kind === "video";
    const videoTrack = pieces.filter((p) => p.media.kind === "video");
    const audioTrack = pieces.filter((p) => p.media.kind === "audio");
    const duration = Math.max(0, ...pieces.map((p) => p.at + p.length));
    const cursor = focus ? focus.at + clamp(position - focus.start, 0, focus.length) : 0;
    const key = "v1:" + session.projectId;
    const error = (e: unknown) => {
        if (e instanceof DOMException && e.name === "AbortError") return;
        tell("操作未完成 · " + (e instanceof Error ? e.message : String(e)));
    };
    function stop() {
        player.current?.pause();
        for (const audio of overdubs.values()) audio.pause();
        setPlaying(false);
    }
    function seek(at: number) {
        if (!focus) return;
        const t = clamp(at, 0, Math.max(0, focus.media.duration - 0.001));
        if (player.current) player.current.currentTime = t;
        setPosition(t);
    }
    function choose(id: string, at?: number) {
        stop();
        select(id);
        const p = clips.find((c) => c.id === id);
        if (p) seekClip(p, at ?? p.start);
    }
    function seekClip(p: Clip, time: number) {
        setPosition(time);
        if (player.current && focus?.asset === p.asset) player.current.currentTime = time;
    }
    function edit(updated: Clip[], id?: string, time?: number) {
        stop();
        history((rows) => [...rows, clips]);
        forward([]);
        setClips(updated);
        const p = updated.find((c) => c.id === (id || active)) ?? updated[0];
        if (p) {
            select(p.id);
            seekClip(p, time ?? p.start);
        }
    }
    function undo(redo: boolean) {
        const queue = redo ? future : past,
            last = queue.at(-1);
        if (!last) return;
        stop();
        if (redo) {
            forward(queue.slice(0, -1));
            history([...past, clips]);
        } else {
            history(queue.slice(0, -1));
            forward([...future, clips]);
        }
        setClips(last);
        select(last[0]?.id ?? "");
        setPosition(last[0]?.start ?? 0);
        if (last[0]) seekClip(last[0], last[0].start);
    }
    async function work(title: string, fn: (signal: AbortSignal) => Promise<void>) {
        if (job.current) return;
        stop();
        tell("");
        setBusy(title);
        const controller = new AbortController();
        job.current = controller;
        try {
            await fn(AbortSignal.any([controller.signal, session.signal]));
        } catch (e) {
            error(e);
        } finally {
            job.current = null;
            setBusy("");
        }
    }
    useEffect(() => {
        const controller = new AbortController(),
            signal = AbortSignal.any([controller.signal, session.signal]);
        void (async () => {
            const sequence = await drafts.getItem<Sequence>(key);
            const saved = sequence?.clips ?? [];
            const clipsToLoad = saved.slice();
            const list = mediaList(session);
            const requested=list.find(s=>s.id===initial.current.node);
            const range=requested&&readRetake(session.getSnapshot().nodes.find(n=>n.id===requested.id)?.metadata?.retake);
            const previous=range&&saved.find(c=>c.id===range.clip&&c.start<=range.start&&c.end>=range.end&&sequence?.sources.some(s=>s.id===range.source&&identity(s)===c.asset));
            const target=previous?undefined:requested;
            const additions = (initial.current.append ?? []).map(id=>{
                const src=list.find(s=>s.id===id && s.kind==="video");
                if(!src)throw Error("选中视频已发生变化，请重新选片。");
                return identity(src);
            });
            const ids = new Set([...saved.map((c) => c.asset),...additions]);
            if (target) ids.add(identity(target));
            for (const id of ids) {
                const src = list.find((s) => identity(s) === id) ?? sequence?.sources.find((s) => identity(s) === id);
                if (!src) throw Error("时间线素材已失效。");
                const asset = await loadAsset(src, signal);
                pool.set(id, asset);
            }
            signal.throwIfAborted();
            let current = previous??clipsToLoad[0];
            if (target) {
                const id = identity(target),
                    media = pool.get(id)!;
                const time = initial.current.time;
                const existing = clipsToLoad.find((c) => c.asset === id && (time == null || (time >= c.start && time < c.end)));
                current = existing ?? { ...fresh(media, 0), asset: id };
                if (!existing) clipsToLoad.push(current);
            }
            if (additions.length) {
                const extra=additions.map(id=>({...fresh(pool.get(id)!,0),asset:id}));
                clipsToLoad.push(...extra);
                current=extra[0];
                history([saved]);
                tell("已按选片顺序追加 "+extra.length+" 段。撤销一次可移除本次追加。");
            }
            setClips(clipsToLoad);
            select(current?.id ?? "");
            setPosition(previous&&range?range.start:initial.current.time ?? current?.start ?? 0);
            setReady(true);
        })()
            .catch((e) => {
                if (!signal.aborted) {
                    // An unavailable new selection must not offer to clear a valid saved timeline.
                    reportMissing(!initial.current.append?.length);
                    error(e);
                }
            })
            .finally(() => {
                if (!signal.aborted) setBusy("");
            });
        return () => {
            controller.abort();
            job.current?.abort();
            if (player.current) {
                player.current.pause();
                player.current.removeAttribute("src");
                player.current.load();
            }
            for (const audio of overdubs.values()) {
                audio.pause();
                audio.removeAttribute("src");
                audio.load();
            }
            overdubs.clear();
            for (const entry of pool.values()) URL.revokeObjectURL(entry.src);
            pool.clear();
        };
    }, [session, key, pool]);
    useEffect(() => {
        if (!ready) return;
        const saved = [...new Set(clips.map((p) => p.asset))].map((id) => {
            const { title, kind, storageKey, url, id: nodeId } = pool.get(id)!;
            return { title, kind, storageKey, url, id: nodeId };
        });
        void drafts.setItem(key, { sources: saved, clips }).catch(() => tell("时间线未能保存，请检查本机空间。"));
    }, [clips, ready, key, pool]);
    useEffect(() => {
        if (speech) voicePanel.current?.scrollIntoView({ block: "nearest" });
    }, [speech]);
    useEffect(
        () => () => {
            if (speech) URL.revokeObjectURL(speech.url);
        },
        [speech],
    );
    useEffect(() => {
        if (!playing || !focus) return;
        const el = player.current;
        if (!el) return;
        el.volume = focus.gain;
        void el.play().catch((e) => {
            if (e.name !== "AbortError") {
                error(e);
                stop();
            }
        });
        let ticket = 0;
        function tick() {
            if (!el || !focus) return;
            const time = el.currentTime;
            setPosition(time);
            if (time < focus.start - 0.08 && el.seeking) {
                ticket = requestAnimationFrame(tick);
                return;
            }
            if (isVideo) {
                const t = focus.at + time - focus.start;
                for (const a of audioTrack) {
                    const audio = overdubs.get(a.id);
                    if (!audio) continue;
                    if (t >= a.at && t < a.at + a.length) {
                        audio.volume = a.gain;
                        if (Math.abs(audio.currentTime - (t - a.at + a.start)) > 0.08) audio.currentTime = t - a.at + a.start;
                        if (audio.paused) void audio.play().catch(() => {});
                    } else audio.pause();
                }
            }
            if (el.ended || time >= focus.end - 0.004) {
                const next = isVideo && videoTrack[videoTrack.findIndex((c) => c.id === focus.id) + 1];
                if (next) {
                    select(next.id);
                    seekClip(next, next.start);
                } else {
                    stop();
                    seek(focus.end - 0.001);
                }
                return;
            }
            ticket = requestAnimationFrame(tick);
        }
        ticket = requestAnimationFrame(tick);
        return () => cancelAnimationFrame(ticket);
    }, [playing, focus]);
    const add = (s: Source) =>
        work("载入素材…", async (signal) => {
            const id = identity(s);
            const media = pool.get(id) ?? (await loadAsset(s, signal));
            pool.set(id, media);
            const p = { ...fresh(media, s.kind === "audio" ? cursor : 0), asset: id };
            edit([...clips, p], p.id);
        });
    function patch(change: Partial<Clip>, time?: number) {
        edit(
            clips.map((p) => (p.id === focus.id ? { ...p, ...change } : p)),
            focus.id,
            time ?? position,
        );
    }
    function split() {
        if (!focus || position <= focus.start || position >= focus.end) return;
        const id = crypto.randomUUID();
        edit(
            clips.flatMap((p) =>
                p.id !== focus.id
                    ? [p]
                    : [
                          { ...p, end: position },
                          { ...p, start: position, id, offset: cursor },
                      ],
            ),
            id,
            position,
        );
    }
    function move(from: string, to: string) {
        if (from === to) return;
        const copy = clips.slice(),
            at = copy.findIndex((p) => p.id === to),
            i = copy.findIndex((p) => p.id === from);
        if (i < 0 || at < 0) return;
        copy.splice(at, 0, ...copy.splice(i, 1));
        edit(copy, from);
    }
    async function capture(kind: "first" | "last" | "current" | "next" | "tail", signal: AbortSignal) {
        const next = kind === "next" || kind === "tail";
        const time = kind === "first" ? focus.start : kind === "last" || kind === "tail" ? focus.end - 0.001 : position;
        const image = await frameAt(focus, time, signal);
        const items = [image];
        if (next && speech && includeVoice) items.push({ data: speech.blob, title: speech.label });
        const made = await insertMedia(session, items, focus.media.id, next, signal);
        close(made.id);
    }
    const [includeVoice, attach] = useState(false);
    const index = videoTrack.findIndex((p) => p.id === active);
    const within = focus && position >= focus.start - 0.0001 && position <= focus.end;
    const pickText = focus?.media.title;
    const candidates=useMemo(()=>{
         const ranges=new Map(session.getSnapshot().nodes.map(n=>[n.id,readRetake(n.metadata?.retake)]));
         return mediaList(session).filter(s=>s.kind==="video"&&s.id!==focus?.media.id).map(s=>({...s,range:ranges.get(s.id)}))
    },[session,focus?.media.id,clips]);


    return (
        <CanvasDialog
            title="画布剪辑"
            open
            width={1160}
            onClose={() => {
                if (!busy) close();
                else job.current?.abort();
            }}
        >
            <div
                className="cger-cut"
                data-canvas-no-zoom
                data-canvas-shortcuts-ignore
                onKeyDown={(e) => {
                    if (isImeComposing(e) || e.key === "Escape") return;
                    e.stopPropagation();
                    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLButtonElement || busy || !focus) return;
                    if (e.code === "Space") {
                        e.preventDefault();
                        if (playing) stop();
                        else {
                            if (!within || position >= focus.end - 0.01) seek(focus.start);
                            setPlaying(true);
                        }
                    }
                    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                        stop();
                        seek(position + (e.key === "ArrowLeft" ? -1 : 1) / 30);
                    }
                }}
                tabIndex={0}
            >
                <div className="cut-row cut-head">
                    <span className="cut-muted">{ready ? "时间线保存在本机" : "本机时间线"}</span>
                    <button disabled={!past.length || !!busy} onClick={() => undo(false)} title="撤销剪辑">
                        <Undo2 />
                    </button>
                    <button disabled={!future.length || !!busy} onClick={() => undo(true)} title="重做剪辑">
                        <Redo2 />
                    </button>
                    <span className="grow" />
                    <label title="初次使用请在剪映设置查看目录，选择 com.lveditor.draft。浏览器还需粘贴完整路径。">
                        <input type="checkbox" checked={changeFolder} onChange={(e) => change(e.target.checked)} /> 重选剪映目录
                    </label>
                    <button
                        title="将原素材、分段和音量写入新的本地剪映草稿，首次使用需选择目录"
                        disabled={!!busy || !clips.length}
                        onClick={() =>
                            work("复制原素材和分轨草稿…", async (signal) => {
                                const title = await sendToJianying(pieces, changeFolder, signal);
                                change(false);
                                tell("已新建剪映草稿 " + title + "。在剪映首页打开。若未显示，请保存工作并重启剪映。");
                            })
                        }
                    >
                        送到剪映 ↗
                    </button>
                    <button
                        className="cut-primary"
                        disabled={!!busy || !videoTrack.length}
                        onClick={() =>
                            work("准备时间线…", async (signal) => {
                                const data = await renderTimeline(pieces, signal, (n) =>
                                    setBusy("正在合成 " + Math.round(100 * n) + "%"),
                                );
                                const node = await insertMedia(session, [{ data, title: "剪辑成片" }], undefined, false, signal);
                                close(node.id);
                            })
                        }
                    >
                        合成视频到画布
                    </button>
                </div>
                {unavailable && (
                    <button
                        onClick={() => {
                            if (!window.confirm("清空当前项目失效的时间线？原素材和画布节点会保留。")) return;
                            reportMissing(false);
                            tell("");
                            setClips([]);
                            select("");
                            setReady(true);
                        }}
                    >
                        清空失效的时间线
                    </button>
                )}
                <fieldset disabled={!!busy || !ready}>
                    <div className="cut-main">
                        <aside>
                            <b>画布素材</b>
                            <label className="cut-import">
                                <Plus /> 导入音视频
                                <input
                                    className="sr-only"
                                    type="file"
                                    accept="video/*,audio/*"
                                    multiple
                                    onChange={(e) => {
                                        const files = Array.from(e.target.files ?? []).filter((f) =>
                                            /^(video|audio)\//.test(f.type),
                                        );
                                        e.target.value = "";
                                        if (!files.length) return;
                                        void work("导入素材…", async (signal) => {
                                            await insertMedia(
                                                session,
                                                files.map((f) => ({ data: f, title: f.name })),
                                                undefined,
                                                false,
                                                signal,
                                            );
                                            setSources(mediaList(session));
                                            tell("素材已放到画布。点素材右侧的 + 加入时间线。");
                                        });
                                    }}
                                />
                            </label>
                            {sources.map((s) => (
                                <button
                                    className="cut-add"
                                    key={s.id}
                                    title={s.title}
                                    aria-label={"加入时间线 " + s.title}
                                    onClick={() => add(s)}
                                >
                                    {s.kind === "video" ? <Film /> : <AudioLines />}
                                    <span className="truncate">{s.title}</span>
                                    <Plus />
                                </button>
                            ))}
                        </aside>
                        <div className="cut-monitor">
                            {focus ? (
                                <>
                                    <div className="cut-view">
                                        {!isVideo && <AudioLines size={60} />}
                                        <video
                                            key={focus.asset}
                                            playsInline
                                            ref={player}
                                            src={focus.media.src}
                                            preload="auto"
                                            onLoadedMetadata={(e) => {
                                                e.currentTarget.currentTime = position;
                                                e.currentTarget.volume = focus.gain;
                                            }}
                                        />
                                        {audioTrack.map((p) => (
                                            <audio
                                                key={p.id}
                                                src={p.media.src}
                                                ref={(el) => {
                                                    if (el) overdubs.set(p.id, el);
                                                    else overdubs.delete(p.id);
                                                }}
                                                preload="metadata"
                                            />
                                        ))}
                                    </div>
                                    <input
                                        aria-label="片段播放位置"
                                        type="range"
                                        min={0}
                                        max={focus.media.duration}
                                        step={0.001}
                                        value={position}
                                        onChange={(e) => {
                                            stop();
                                            seek(Number(e.target.value));
                                        }}
                                    />
                                    <div className="cut-row">
                                        <button
                                            aria-label="上一格"
                                            title="向前 1/30 秒"
                                            onClick={() => {
                                                stop();
                                                seek(position - 1 / 30);
                                            }}
                                        >
                                            <ChevronLeft />
                                        </button>
                                        <button
                                            aria-label={playing ? "暂停预览" : "播放预览"}
                                            onClick={() => {
                                                if (playing) stop();
                                                else {
                                                    if (!within || position >= focus.end - 0.01) seek(focus.start);
                                                    setPlaying(true);
                                                }
                                            }}
                                        >
                                            {playing ? <Pause /> : <Play />}
                                        </button>
                                        <button
                                            aria-label="下一格"
                                            title="向后 1/30 秒"
                                            onClick={() => {
                                                stop();
                                                seek(position + 1 / 30);
                                            }}
                                        >
                                            <ChevronRight />
                                        </button>
                                        <span className="cut-time">
                                            {stamp(position)} / {stamp(focus.media.duration)}
                                        </span>
                                        <span className="grow" />
                                        <button disabled={position >= focus.end - 0.002} onClick={() => patch({ start: position })}>
                                            设入点
                                        </button>
                                        <button disabled={position <= focus.start + 0.002} onClick={() => patch({ end: position })}>
                                            设出点
                                        </button>
                                    </div>
                                </>
                            ) : (
                                <div className="cut-empty">
                                    <Film />
                                    从左侧加入素材，或从视频节点进入剪辑
                                </div>
                            )}
                        </div>
                        <aside>
                            <b className="block truncate">{pickText || "片段"}</b>
                            {focus && (
                                <>
                                    <div className="cut-row cut-muted">
                                        <span>
                                            {stamp(focus.start)} → {stamp(focus.end)}
                                        </span>
                                        <button onClick={() => patch({ start: 0, end: focus.media.duration })}>重置</button>
                                    </div>
                                    <label className="cut-row">
                                        音量{" "}
                                        <input
                                            type="range"
                                            aria-label="片段音量"
                                            min="0"
                                            max="1"
                                            step=".01"
                                            value={focus.gain}
                                            onChange={(e) => patch({ gain: Number(e.target.value) })}
                                        />
                                        {Math.round(100 * focus.gain)}%
                                    </label>
                                    {!isVideo && (
                                        <label className="cut-row">
                                            起点（秒）
                                            <input
                                                key={focus.id + "-" + focus.offset}
                                                type="number"
                                                min="0"
                                                step=".01"
                                                defaultValue={focus.offset}
                                                onBlur={(e) => {
                                                    const offset = Math.max(0, Number(e.target.value) || 0);
                                                    if (offset !== focus.offset) patch({ offset });
                                                    else e.target.value = String(offset);
                                                }}
                                                onKeyDown={(e) => {
                                                    if (e.key === "Enter") e.currentTarget.blur();
                                                }}
                                            />
                                        </label>
                                    )}
                                    {isVideo && (
                                        <>
                                            <div className="cut-row">
                                                <button onClick={() => work("正在截帧…", (s) => capture("first", s))}>
                                                    截首帧
                                                </button>
                                                <button
                                                    disabled={!within}
                                                    onClick={() => work("正在截帧…", (s) => capture("current", s))}
                                                >
                                                    截当前帧
                                                </button>
                                                <button onClick={() => work("正在截帧…", (s) => capture("last", s))}>截尾帧</button>
                                            </div>
                                            <button
                                                className="cut-primary w-full"
                                                disabled={!within}
                                                onClick={() => work("生成起始图与下一镜…", (s) => capture("next", s))}
                                            >
                                                <Camera />
                                                截当前帧接下一镜
                                            </button>
                                            <button
                                                className="w-full"
                                                onClick={() => work("截取片段末帧…", (s) => capture("tail", s))}
                                            >
                                                尾帧接下一镜
                                            </button>
                                            <RetakePanel key={[focus.id,focus.start,focus.end].join("/")} piece={focus} choices={candidates} position={position} busy={!!busy}
                                             prepare={(range,note)=>work("提取选段首尾帧…",async signal=>{
                                               const first=await frameAt(focus,range.start,signal);
                                               const last=await frameAt(focus,range.end-Math.min(.001,(range.end-range.start)/2),signal);
                                               const made=await insertMedia(session,[first,last],focus.media.id,true,signal,{...range,note});
                                               close(made.id);
                                             })}
                                             replace={(start,end,source)=>work("核对替换片段…",async signal=>{
                                               const key=identity(source);
                                               const asset=pool.get(key)??await loadAsset(source,signal);
                                               pool.set(key,asset);
                                               signal.throwIfAborted();
                                               if(asset.duration<end-start-1e-6)throw Error("视频短于选段，请缩短选段或使用更长的视频。");
                                               const {updated,part}=spliceShot(clips,focus,start,end,key);
                                               edit(updated,part.id);
                                               tell("已替换选段，前后时间不变。可撤销。");
                                             })}/>
                                        </>
                                    )}
                                    <button
                                        className="w-full"
                                        onClick={() =>
                                            work("正在读取对白…", async (signal) => {
                                                const input = await mono(focus).catch(() => {
                                                    throw Error("无法读取音轨，请检查选段是否含有可解码的声音。");
                                                });
                                                setBusy("本机分离对白、音乐和音效…");
                                                const voice = await separateVoice(input, signal, (n) =>
                                                    setBusy("分离人声 " + Math.round(100 * n) + "%"),
                                                );
                                                signal.throwIfAborted();
                                                const blob = wav(voice);
                                                setSpeech({
                                                    blob,
                                                    url: URL.createObjectURL(blob),
                                                    label: focus.media.title + " · 人声",
                                                    id: focus.media.id,
                                                });
                                                attach(true);
                                                tell("已分离入点到出点间的对白。试听后可放到画布，或与截帧一起接下一镜。");
                                            })
                                        }
                                    >
                                        <AudioLines />
                                        分离选段人声
                                    </button>
                                    <p className="cut-muted">请选择有权使用的单人对白。多人同时说话时会保留混合人声。</p>
                                </>
                            )}
                            {speech && (
                                <div className="cut-voice" ref={voicePanel}>
                                    <b className="block truncate">{speech.label}</b>
                                    <audio src={speech.url} controls preload="auto" />
                                    <label>
                                        <input type="checkbox" checked={includeVoice} onChange={(e) => attach(e.target.checked)} />{" "}
                                        截帧续拍时带上这段人声
                                    </label>
                                    <div className="cut-row">
                                        {[false, true].map((next) => (
                                            <button
                                                key={String(next)}
                                                onClick={() =>
                                                    work("保存人声…", async (signal) => {
                                                        const node = await insertMedia(
                                                            session,
                                                            [{ data: speech.blob, title: speech.label }],
                                                            speech.id,
                                                            next,
                                                            signal,
                                                        );
                                                        close(node.id);
                                                    })
                                                }
                                            >
                                                {next ? "人声接下一镜" : "存为音频节点"}
                                            </button>
                                        ))}
                                    </div>
                                </div>
                            )}
                        </aside>
                    </div>
                    <div className="cut-row cut-actions">
                        <button
                            onClick={() => {
                                const first = videoTrack[0];
                                if (first) {
                                    select(first.id);
                                    seekClip(first, first.start);
                                    setPlaying(true);
                                }
                            }}
                            disabled={!videoTrack.length}
                        >
                            <Play />
                            从头播放
                        </button>
                        <button
                            disabled={!within || position - focus.start < 0.002 || focus.end - position < 0.002}
                            onClick={split}
                        >
                            <Scissors />
                            分割
                        </button>
                        <button title="前移" disabled={index <= 0} onClick={() => move(active, videoTrack[index - 1].id)}>
                            <ArrowLeft />
                        </button>
                        <button
                            title="后移"
                            disabled={index < 0 || index === videoTrack.length - 1}
                            onClick={() => move(active, videoTrack[index + 1].id)}
                        >
                            <ArrowRight />
                        </button>
                        <button title="移出时间线" disabled={!focus} onClick={() => edit(clips.filter((p) => p.id !== focus.id))}>
                            <Trash2 />
                        </button>
                        <span className="grow" />
                        <span className="cut-time">
                            {stamp(cursor)} / {stamp(duration)}
                        </span>
                        <label className="cut-row">
                            缩放
                            <input
                                type="range"
                                aria-label="缩放时间线"
                                min="3"
                                max="120"
                                value={zoom}
                                onChange={(e) => setZoom(+e.target.value)}
                            />
                        </label>
                    </div>
                    <div className="cut-lanes">
                        <div style={{ width: Math.max(530, Math.min(500000, duration * zoom)) }} className="relative">
                            <div className="cut-ruler">
                                {Array.from(
                                    { length: Math.min(1000, Math.ceil(duration / Math.max(1, Math.ceil(70 / zoom)))) },
                                    (_, i) => (
                                        <span key={i} style={{ width: Math.max(1, Math.ceil(70 / zoom)) * zoom }}>
                                            {stamp(i * Math.max(1, Math.ceil(70 / zoom))).slice(0, 5)}
                                        </span>
                                    ),
                                )}
                            </div>
                            {[videoTrack, ...audioTrack.map((p) => [p]), ...(!audioTrack.length ? [[]] : [])].map((lane, i) => (
                                <div key={i} className="cut-lane">
                                    {!lane.length && <span>{i ? "A · 从左侧添加音频" : "V · 加入视频片段"}</span>}
                                    {lane.map((p) => (
                                        <button
                                            key={p.id}
                                            draggable={!i}
                                            onDragStart={(e) => e.dataTransfer.setData("application/x-cger-clip", p.id)}
                                            onDragOver={(e) => e.preventDefault()}
                                            onDrop={(e) => {
                                                e.preventDefault();
                                                if (!i) move(e.dataTransfer.getData("application/x-cger-clip"), p.id);
                                            }}
                                            onClick={(e) => {
                                                const box = e.currentTarget.getBoundingClientRect();
                                                choose(
                                                    p.id,
                                                    p.start + (clamp(e.clientX - box.left, 0, box.width) / box.width) * p.length,
                                                );
                                            }}
                                            className={"cut-piece " + (i ? "sound " : "") + (active === p.id ? "selected" : "")}
                                            style={{ left: p.at * zoom, width: Math.max(2, p.length * zoom) }}
                                            title={p.media.title + " · " + stamp(p.length)}
                                        >
                                            <span>
                                                {i ? "A" : "V"}　{p.media.title} · {p.length.toFixed(2)}s
                                            </span>
                                        </button>
                                    ))}
                                </div>
                            ))}
                            <div className="cut-headline" style={{ left: cursor * zoom }} />
                        </div>
                    </div>
                </fieldset>
                <div className="cut-row cut-status" role="status">
                    {busy || note || "点击轨道定位，拖动视频片段排序。分割和移除只改变剪辑，不更改原素材。"}
                    {busy && job.current && <button onClick={() => job.current?.abort()}>取消</button>}
                </div>
            </div>
        </CanvasDialog>
    );
}
