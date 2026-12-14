import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { readMediaBlob } from "@workbench/services/file-storage";
import { readNodeResource } from "@workbench/lib/canvas/node-registry";
import { registerChangedCanvasAssets } from "@workbench/lib/canvas/register-canvas-asset";
import { CanvasDialog } from "../canvas-dialog";
import { separateVoice } from "./voice";
import { insertMedia } from "./nodes";
import { wav, pcmWav, pcmSlice, mixMono } from "./media";
import { Trim } from "./trim";

export type AudioAction = { id: string; mode: "voice" | "trim"; time: number };
export function NodeAudio({ session, action, close }: { session: CanvasSession; action: AudioAction; close: (focus?: string) => void }) {
    const [audio, loaded] = useState<AudioBuffer>();
    const [busy, status] = useState("正在读取音轨…");
    const [error, warn] = useState("");
    const slice = useRef<Awaited<ReturnType<typeof pcmSlice>>>(undefined);
    const job = useRef<AbortController | null>(null);
    const voice = action.mode === "voice";
    const node = session.getSnapshot().nodes.find((n) => n.id === action.id);
    const title = node?.title || "音频";
    const source = node && readNodeResource(node, "render");
    const key = source?.storageKey,
        url = key ? undefined : source?.url;

    async function place(items: { title: string; data: Blob }[], signal: AbortSignal) {
        signal.throwIfAborted();
        const prior = session.getSnapshot().nodes;
        const latest = prior.find((n) => n.id === action.id);
        const r = latest && readNodeResource(latest, "render");
        if (!r || (key ? r.storageKey !== key : r.url !== url)) throw Error("原素材发生变化，请重新选择。");
        status("正在创建音频节点…");
        const made = await insertMedia(session, items, action.id, false, signal);
        registerChangedCanvasAssets(prior, session.getSnapshot().nodes, "画布音频");
        close(made.id);
        toast.success(
            voice
                ? "人声已放在原节点旁，可直接修剪或绑定音色"
                : items.length === 2
                  ? "已剪开为两个音频节点，原音频保留"
                  : "选段已保存到画布，原音频保留",
        );
    }
    useEffect(() => {
        const task = new AbortController();
        job.current = task;
        const signal = AbortSignal.any([session.signal, task.signal]);
        async function load() {
            if (!key && !url) throw Error("节点缺少素材，请先导入音频或视频。");
            const file = await readMediaBlob(key, url, { signal });
            signal.throwIfAborted();
            const decoded = await new OfflineAudioContext(2, 1, 44100).decodeAudioData(await file.arrayBuffer()).catch(() => {
                throw Error("没有可读取的音轨。请确认素材带声音，并检查当前设备是否支持该格式。");
            });
            signal.throwIfAborted();
            if (!voice) {
                slice.current = await pcmSlice(file, decoded);
                signal.throwIfAborted();
                loaded(decoded);
                status("");
                return;
            }
            status("正在本机分离人声…");
            const input = mixMono(decoded, 0, decoded.length);
            const vocal = await separateVoice(input, signal, (n) => status("正在分离人声 " + Math.round(n * 100) + "%"));
            signal.throwIfAborted();
            await place([{ title: title + " · 人声", data: wav(vocal) }], signal);
        }
        void load().catch((e) => {
            if (!signal.aborted) {
                warn(e instanceof Error ? e.message : "音频处理失败，请检查素材。");
                status("");
            }
        });
        return () => task.abort();
    }, [session, action, key, url]);
    const save = async (parts: [number, number][]) => {
        if (!job.current || !audio || busy) return;
        const signal = AbortSignal.any([session.signal, job.current.signal]);
        warn("");
        try {
            const channels = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i));
            const items = parts.map(([start, end], i) => ({
                title:
                    title +
                    " · " +
                    (parts.length === 2 ? (i ? "后段" : "前段") : "选段") +
                    " " +
                    (start / audio.sampleRate).toFixed(3) +
                    "–" +
                    (end / audio.sampleRate).toFixed(3) +
                    "s",
                data:
                    slice.current?.(start, end) ??
                    pcmWav(
                        channels.map((c) => c.subarray(start, end)),
                        audio.sampleRate,
                    ),
            }));
            await place(items, signal);
        } catch (e) {
            if (!signal.aborted) {
                status("");
                warn(e instanceof Error ? e.message : "无法保存到画布，请检查本地存储。");
            }
        }
    };
    return (
        <CanvasDialog
            title={voice ? "分离人声" : "音频修剪"}
            open
            width={voice ? 400 : 530}
            onClose={() => {
                job.current?.abort();
                close();
            }}
        >
            <div className="node-tools">
                <p className="nt-caption">{title} · 本机处理，保留原素材</p>
                {voice && <p className="nt-caption">分离整段对白与背景声，可能残留伴奏。多人同时说话时无法单独提取某个人。</p>}
                {busy && (
                    <>
                        <div role="status">{busy}</div>
                        <button
                            onClick={() => {
                                job.current?.abort();
                                close();
                            }}
                        >
                            取消处理
                        </button>
                    </>
                )}
                {error && <p role="alert">{error}</p>}
                {!busy && audio && <Trim audio={audio} initial={action.time} save={save} />}
            </div>
        </CanvasDialog>
    );
}
