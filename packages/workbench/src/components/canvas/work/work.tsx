import { displayModelName } from "@workbench/lib/cger-catalog";
import { rememberText } from "./originals";
import { addMusicNode } from "./music-node";
import { Music2 } from "lucide-react";
import { installCanvasClient } from "../../agent/personal-bridge";
import { useSubscriptionEffort } from "./subscription-effort";
import { SubscriptionHelp } from "./subscription-help";
import { useEffect, useState, useRef, useSyncExternalStore } from "react";
import {
    Sparkles,
    Wallet,
    RefreshCw,
    ArrowUpRight,
    ArrowDownToLine,
    Clapperboard,
    Square,
    Play,
    FileText,
    Monitor,
    Copy,
} from "lucide-react";
import { type Position, CanvasNodeType as Type } from "@infinite-canvas/shared/canvas/schema/canvas";

import { createCanvasNode } from "@workbench/lib/canvas/canvas-node-factory";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { ModelPicker } from "@workbench/components/model-picker";
import { useConfigStore, encodeGroupModel, modelOptionName, getModelConfigIssue } from "@workbench/stores/use-config-store";
import { isCgerUrl } from "@workbench/lib/model-utils";
import { useCatalogSync, syncCatalog } from "@workbench/stores/use-catalog-sync";
import { CgerBalance } from "../../layout/cger-balance";
import { requestImageQuestion } from "@workbench/services/api/image";
import { blobToDataUrl } from "@workbench/services/image-storage";
import { addShots, availableMedia, parseShots, nextSpace } from "../shots/graph";
import { CanvasDialog } from "../canvas-dialog";
import { FolderPane, type Action } from "./Folder";
import { hasHost, post, decode, content, read, mime, type Listing, type Catalog } from "./bridge";
import "./work.css";

import { clients, isSubscription } from "./bridge";
const kinds = { text: "文字", image: "图片", video: "视频", audio: "音频" };
type Mode = keyof typeof kinds;
type Client = (typeof clients)[number][0];
type Props = {
    session: CanvasSession;
    center: () => Position;
    close: (focus?: string) => void;
    importFiles: (files: File[]) => Promise<string | undefined>;
};
const outputDirs = { image: "04-生成图片", video: "05-生成视频", audio: "06-音频" };
type Delivery = { base: string; dir: string; file: string; kind: Exclude<Mode, "text"> };
type Draft = { prompt: string; result: string; source: string; ticket?: string; delivery?: Delivery };
const drafts = new WeakMap<CanvasSession, Draft>();
function note(e: unknown) {
    return e instanceof Error ? e.message : typeof e === "string" ? e : "操作未完成，请检查客户端。";
}
function duration(n: number) {
    return !n ? "当前" : n % 1440 === 0 ? n / 1440 + " 天" : n % 60 === 0 ? n / 60 + " 小时" : n + " 分钟";
}
function create(session: CanvasSession, center: Position, text: string, title: string, kind: Mode = "text", model?: string) {
    const node = createCanvasNode(
        kind,
        center,
        kind === "text" ? { content: text, status: "success" } : { composerContent: text, model },
    );
    node.title = title;
    if (kind === "text") {
        node.width = 410;
        node.height = 330;
    }
    node.position = nextSpace(session.getSnapshot().nodes, center, node.width, node.height);
    session.transact([{ type: "add_node", node }], {
        source: { kind: "ui" },
        selection: { nodeIds: [node.id], connectionId: null },
    });
    return node.id;
}
async function copy(s: string) {
    try {
        await navigator.clipboard.writeText(s);
    } catch {
        const t = document.createElement("textarea");
        t.value = s;
        document.querySelector(".cw-panel")!.append(t);
        try {
            t.select();
            if (!document.execCommand("copy")) throw Error("无法写入剪贴板，请手动复制任务。");
        } finally {
            t.remove();
        }
    }
}
export function Work({ session, center, close, importFiles }: Props) {
    const project = session.projectId;
    const state = useSyncExternalStore(session.subscribe, session.getSnapshot);
    const selected = state.nodes.filter((n) => state.selection.nodeIds.includes(n.id));
    const media = availableMedia(selected);
    const pictures = media.filter((m) => m.kind === "image");
    const words = selected
        .map((n) => (n.type === "text" ? n.metadata?.content : n.metadata?.prompt || n.metadata?.composerContent))
        .filter(Boolean)
        .join("\n\n");
    const config = useConfigStore((s) => s.config);
    const groups = config.channels
        .filter((c) => isCgerUrl(c.baseUrl))
        .flatMap((c) => c.groups)
        .filter((g) => g.apiKey?.trim() || g.hasApiKey);
    const [relay, route] = useState(false);
    const [client, choose] = useState<Client>("codex");
    const [, label, url] = clients.find((c) => c[0] === client)!;
    const [installed, found] = useState<string[]>([]);
    const [kind, mode] = useState<Mode>("text");
    const [nativeModel, model] = useState("");
    const [remote, remoteModel] = useState("");
    const [key, which] = useState("");
    const group = key ? groups.find((g) => g.id === key) : groups[0];
    const status = useCatalogSync((s) => (group ? s[group.id] : undefined));
    const options = group?.models.filter((m) => !m.unavailable && m.capability === kind) ?? [];
    const picked = options.find((m) => m.name === remote);
    const value = group && picked ? encodeGroupModel(group.id, picked.name) : "";
    const [listing, setList] = useState<Catalog>();
    const [error, warn] = useState("");
    const [refresh, reload] = useState(0);
    const [busy, working] = useState(false);
    const [linked, reference] = useState(false);
    const [info, notice] = useState("");
    const [folder, bind] = useState("");
    const [draft, set] = useState<Draft>(() => drafts.get(session) ?? { prompt: "", result: "", source: "" });
    const { prompt, result, source, ticket, delivery } = draft;
    function patch(diff: Partial<Draft>) {
        set((prev) => ({ ...prev, ...diff }));
    }
    useEffect(() => {
        drafts.set(session, draft);
    }, [session, draft]);
    useEffect(() => {
        if (hasHost)
            void post<string[]>(project, "desktops")
                .then(found)
                .catch(() => {});
    }, [project]);
    useEffect(() => {
        setList(undefined);
        warn("");
        reference(false);
        if (!hasHost || relay || !isSubscription(client)) return;
        const abort = new AbortController();
        void post<Catalog>(project, "catalog", { provider: client }, abort.signal)
            .then((c) => {
                if (!abort.signal.aborted) {
                    if (!c.models.length) throw Error("此账号没有返回模型，请在官方客户端检查订阅与登录。");
                    setList(c);
                    model((old) =>
                        c.models.some((m) => m.id === old) ? old : (c.models.find((m) => m.primary) || c.models[0])?.id || "",
                    );
                }
            })
            .catch((e) => {
                if (!abort.signal.aborted) warn(note(e));
            });
        return () => abort.abort();
    }, [client, relay, project, refresh]);
    useEffect(() => {
        if (!ticket) return;
        const written = state.nodes.find((n) => n.type === "text" && n.title === ticket && n.metadata?.content);
        if (written) {
            rememberText(project, written.metadata!.content!);
            patch({ ticket: undefined, result: written.metadata!.content!, source: ticket });
            notice("桌面端结果已回到原画布。");
        }
    }, [state.nodes, ticket]);
    const running = useRef<AbortController | null>(null);
    useEffect(() => () => running.current?.abort(), []);
    const action: Action = async (fn) => {
        if (running.current) return;
        const control = new AbortController();
        const stop = () => control.abort();
        session.signal.addEventListener("abort", stop, { once: true });
        running.current = control;
        working(true);
        notice("");
        try {
            await fn(control.signal);
        } catch (e) {
            notice(control.signal.aborted ? "已停止本机等待，已提交的请求请在原平台核对。" : note(e));
        } finally {
            session.signal.removeEventListener("abort", stop);
            running.current = null;
            working(false);
        }
    };
    const fit = listing?.models.find((m) => m.id === nativeModel);
    const effort = useSubscriptionEffort(client, fit);
    const directText = hasHost && !relay && kind === "text" && isSubscription(client);
    const automatic = !relay && !!fit && (kind === "text" || (client === "codex" && kind === "image"));
    const loading = !relay && hasHost && isSubscription(client) && !listing && !error;
    const imagesOK = automatic && fit?.vision;
    const insert = async (files: File[]) => {
        const documents = files.filter((f) => f.type.startsWith("text/"));
        const other = files.filter((f) => !documents.includes(f));
        let id: string | undefined;
        for (const doc of documents) id = create(session, center(), await doc.text(), doc.name);
        if (other.length) {
            id = await importFiles(other);
            if (id && other.some(f => f.name.startsWith("Codex-"))) {
                session.transact([{ type: "update_node", id, metadata: { cgerOutput: true } }], { source: { kind: "ui" } });
            }
        }
        if (id) close(id);
    };
    const add = (s: string) => patch({ prompt: [prompt, s].filter(Boolean).join("\n\n") });
    function submit() {
        action(async (signal) => {
            if (!prompt.trim()) return;
            if (relay) {
                if (!group || !picked || !value) throw Error("请选择可用的 CGER 模型。");
                const issue = getModelConfigIssue(config, value);
                if (issue) throw Error(issue.message);
                if (kind !== "text") {
                    close(create(session, center(), prompt, "CGER · " + displayModelName(picked), kind, value));
                    return;
                }
                if (
                    !confirm(
                        "使用 CGER Key 分组「" + group.name + "」的 " + picked.name + " 执行文字任务？将按模型价格扣减 CGER 余额。",
                    )
                )
                    return;
                const answer = await requestImageQuestion(
                    { ...config, model: value, systemPrompt: "" },
                    [{ role: "user", content: prompt }],
                    () => {},
                    { signal },
                );
                signal.throwIfAborted();
                rememberText(project, answer);
                patch({ result: answer, source: "CGER · " + picked.name, ticket: undefined });
                window.dispatchEvent(new CustomEvent("cger:balance", { detail: group.id }));
                notice("已完成，可编辑或写入画布。");
                return;
            }
            if (automatic) {
                const images =
                    linked && imagesOK ? await Promise.all(pictures.map(async (m) => blobToDataUrl(await content(m, signal)))) : [];
                const reply = await post<{ text?: string; image?: string; model: string }>(
                    project,
                    "run",
                    { provider: client, kind, model: nativeModel, effort: effort.value, text: prompt, images },
                    signal,
                );
                if (reply.image) {
                    await insert([new File([decode(reply.image)], "Codex-" + crypto.randomUUID() + ".png", { type: "image/png" })]);
                    return;
                }
                if (!reply.text) throw Error("订阅没有返回正文。");
                rememberText(project, reply.text);
                patch({ result: reply.text, source: label + " · " + reply.model, ticket: undefined });
                notice("订阅任务完成。可检查结果，再写入画布。");
                reload((n) => n + 1);
                return;
            }
            if (directText) throw Error("请先连接官方客户端。");
            const id = crypto.randomUUID(),
                title = label + " · " + id.slice(0, 8);
            const delivery =
                kind !== "text" && folder
                    ? { base: folder, dir: outputDirs[kind], kind, file: "CGER-" + id.slice(0, 8) }
                    : undefined;
            const mcp =
                kind === "text"
                    ? "如已连接 cger_canvas，先调用 canvas_capabilities、canvas_project_list。仅当当前画布 ID 为 " +
                      project +
                      " 时，用 canvas_query 获取版本，调用 canvas_script_content_save 新建文字节点，标题严格用「" +
                      title +
                      "」，commandId 用 " +
                      id +
                      "，传入完整答案为 content。先 preview 再 canvas_apply，超时查原单，不重发。否则直接回复正文。"
                    : "请在本客户端执行" +
                      kinds[kind] +
                      "生成。如能写文件，请将结果另存为 CGER-" +
                      id.slice(0, 8) +
                      " 的新文件" +
                      (folder ? "，保存到 " + folder + "/" + outputDirs[kind] : "") +
                      "。不能保存时请提供官方下载入口。";
            const text = [
                "使用当前官方客户端内已允许的订阅额度。若不支持或需额外付费请停止，不要调用其他 API，不修改原文件。",
                mcp,
                "任务",
                prompt,
            ].join("\n\n");
            await copy(text);
            patch({ ticket: kind === "text" ? title : undefined, delivery });
            let opened = false;
            if (installed.includes(client)) opened = await post<boolean>(project, "open", { provider: client }).catch(() => false);
            notice(
                "已复制任务。" +
                    (opened ? "" : "打开官方桌面版，") +
                    "粘贴、选择模型并确认发送。" +
                    (kind === "text"
                        ? "连好 MCP 可写回，否则将回复粘贴到结果区。"
                        : "保存到约定目录后点「取回成品」，也可以直接导入文件。"),
            );
        });
    }
    const retrieve = () =>
        action(async (signal) => {
            if (!delivery || folder !== delivery.base) throw Error("当前项目目录已更改，请手动选择成品。");
            const parts = [delivery.dir];
            const listing = await post<Listing>(project, "folderList", { parts });
            if (listing.root !== delivery.base) throw Error("项目目录已更改，请重新选择。");
            const files = listing.entries.filter(
                (f) =>
                    !f.folder &&
                    f.name.split(".").slice(0, -1).join(".") === delivery.file &&
                    mime(f.name).startsWith(delivery.kind + "/"),
            );
            if (files.length !== 1)
                throw Error("请确认 " + delivery.dir + " 中已有唯一的 " + delivery.file + " 成品，或选择「导入成品」。");
            const file = await read(project, parts, files[0], signal);
            const id = await importFiles([file]);
            if (id) {
                drafts.set(session, { ...draft, delivery: undefined });
                close(id);
            }
        });
    const selectedRelay = relay && picked;
    const disabled = !prompt.trim() || loading || (directText && !automatic) || (relay ? !picked : automatic && !!listing?.blocked);
    const taskLabel = relay
        ? kind === "text"
            ? "使用 CGER 余额执行"
            : "创建 CGER " + kinds[kind] + "节点"
        : automatic || directText
          ? kind === "image"
              ? "用订阅生图"
              : "使用订阅执行"
          : installed.includes(client)
            ? "复制任务并打开 " + label
            : "复制桌面任务";
    const fileRef = useRef<HTMLInputElement>(null);
    return (
        <CanvasDialog
            open
            title="模型工作台"
            width={1060}
            onClose={() => {
                if (!busy) close();
            }}
        >
            <div
                className="cw-panel"
                data-canvas-no-zoom
                onKeyDown={(e) => {
                    if (e.key !== "Escape") e.stopPropagation();
                }}
            >
                <fieldset disabled={busy}>
                    <div className="cw-line cw-tabs">
                        <button
                            aria-pressed={!relay}
                            onClick={() => {
                                route(false);
                                notice("");
                            }}
                        >
                            <Monitor />
                            官方订阅
                        </button>
                        <button
                            aria-pressed={relay}
                            onClick={() => {
                                route(true);
                                notice("");
                            }}
                        >
                            <Wallet />
                            CGER Key
                        </button>
                        <button title="创建 Google 订阅音乐节点，沿用工作台提示词和选中的文本，不扣 CGER"
                            onClick={() => {
                                const existing = selected.length === 1 && selected[0].type === "audio" && selected[0].metadata?.googleMusic && !prompt ? selected[0] : null;
                                close(existing?.id ?? addMusicNode(session, center(), prompt, selected.filter(n => n.type === "text").map(n => n.id)));
                            }}>
                            <Music2 />Google 音乐
                        </button>
                        <div className="grow" />
                        <small>各线路独立计费，失败不会自动切换</small>
                    </div>
                    <div className={"cw-main " + (hasHost ? "" : "cw-web")}>
                        <FolderPane
                            project={project}
                            action={action}
                            notice={notice}
                            attach={add}
                            insert={insert}
                            selected={media}
                            output={result}
                            folderChanged={bind}
                        />
                        <section>
                            {!relay ? (
                                <div className="cw-line cw-providers">
                                    {clients.map(([key, name]) => (
                                        <button
                                            aria-pressed={client === key}
                                            key={key}
                                            onClick={() => {
                                                if (key === client) return;
                                                setList(undefined);
                                                warn("");
                                                choose(key);
                                                notice("");
                                            }}
                                        >
                                            {name}
                                        </button>
                                    ))}
                                </div>
                            ) : (
                                <div className="cw-line">
                                    <strong>CGER 余额</strong>
                                    {!!groups.length && (
                                        <select
                                            aria-label="CGER 分组"
                                            value={group?.id || ""}
                                            onChange={(e) => {
                                                which(e.target.value);
                                                remoteModel("");
                                            }}
                                        >
                                            {!group && <option value="">重新选择分组</option>}
                                            {groups.map((g) => (
                                                <option key={g.id} value={g.id}>
                                                    {g.name}
                                                </option>
                                            ))}
                                        </select>
                                    )}
                                    {group && (
                                        <>
                                            <CgerBalance group={group} />
                                            <button onClick={() => void syncCatalog(group.id)} disabled={status?.kind === "busy"}>
                                                同步目录
                                            </button>
                                        </>
                                    )}
                                    <button
                                        onClick={() => {
                                            close();
                                            useConfigStore.getState().openConfigDialog();
                                        }}
                                    >
                                        {group ? "管理 Key" : "填入 CGER Key"}
                                    </button>
                                </div>
                            )}
                            <div className="cw-line">
                                {(Object.keys(kinds) as Mode[]).map((k) => (
                                    <button
                                        key={k}
                                        aria-pressed={kind === k}
                                        onClick={() => {
                                            mode(k);
                                            remoteModel("");
                                            reference(false);
                                            notice("");
                                        }}
                                    >
                                        {kinds[k]}
                                    </button>
                                ))}
                                <div className="grow" />
                                {!relay && (
                                    <>
                                        <small>
                                            {installed.includes(client)
                                                ? "已检测到桌面版"
                                                : hasHost
                                                  ? "未检测到桌面版"
                                                  : "桌面端交接"}
                                        </small>
                                        <a href={url} target="_blank" rel="noreferrer">
                                            官方入口
                                            <ArrowUpRight />
                                        </a>
                                    </>
                                )}
                            </div>
                            <div className="cw-box">
                                {relay ? (
                                    <>
                                        <div className="cw-line">
                                            {group && <ModelPicker
                                                groupId={group.id}
                                                config={config}
                                                value={value}
                                                capability={kind}
                                                className="min-w-0 flex-1"
                                                placeholder={`选择${kinds[kind]}模型 · ${options.length} 个`}
                                                onChange={id => remoteModel(modelOptionName(id))}
                                            />}
                                            {selectedRelay && <b>{selectedRelay.catalog?.fee || "按所选模型计费"}</b>}
                                        </div>
                                        {selectedRelay && selectedRelay.catalog?.summary && (
                                            <small className="block whitespace-normal break-words">{selectedRelay.catalog.summary}</small>
                                        )}
                                        <small>
                                            {status?.text} {picked?.catalog?.warning}{" "}
                                            {kind !== "text"
                                                ? "建节点不扣费，确认节点参数并生成时才使用 CGER 余额。"
                                                : "提交时按用量扣减当前 Key 余额。"}
                                        </small>
                                    </>
                                ) : (
                                    <>
                                        {isSubscription(client) && hasHost && (
                                            <div className="cw-line">
                                                {automatic && (
                                                    <select
                                                        aria-label="订阅模型"
                                                        className="grow"
                                                        value={nativeModel}
                                                        onChange={(e) => {
                                                            model(e.target.value);
                                                            reference(false);
                                                        }}
                                                    >
                                                        {listing?.models.map((m) => (
                                                            <option value={m.id} key={m.id}>
                                                                {m.label}
                                                            </option>
                                                        ))}
                                                    </select>
                                                )}
                                                {automatic && effort.control}
                                                {loading && <span>正在核对官方客户端…</span>}
                                                {listing && (
                                                    <b>
                                                        {listing.plan.toUpperCase()} · {listing.models.length} 个模型
                                                    </b>
                                                )}
                                                <button aria-label="刷新订阅" onClick={() => reload((n) => n + 1)}>
                                                    <RefreshCw />
                                                </button>
                                            </div>
                                        )}
                                        {client === "minimax" && (
                                            <div className="cw-line">
                                                <button
                                                    type="button"
                                                    disabled={busy}
                                                    onClick={() =>
                                                        void action(async () => notice(await installCanvasClient("minimax")))
                                                    }
                                                >
                                                    {hasHost ? "一键安装画布 MCP" : "下载画布 MCP 安装器"}
                                                </button>
                                                <small>仅从 MiniMax Code 反向操作画布时需要安装 MCP。</small>
                                            </div>
                                        )}
                                        {listing?.windows.map((w, i) => (
                                            <small
                                                className="cw-quota"
                                                key={i}
                                                title={w.reset ? "重置时间 " + new Date(w.reset * 1000).toLocaleString() : ""}
                                            >
                                                {duration(w.minutes)}额度剩余 {w.remaining}%
                                            </small>
                                        ))}
                                        {error && (
                                            <SubscriptionHelp
                                                key={client}
                                                project={project}
                                                provider={client}
                                                error={error}
                                                retry={() => reload((n) => n + 1)}
                                            />
                                        )}
                                        {automatic ? (
                                            <small>
                                                {listing?.blocked ||
                                                    (kind === "image"
                                                        ? "图片额度以 Codex 实际返回为准，生成成功后直接加入画布。"
                                                        : "通过本机官方客户端处理，任务内容会发往对应模型。")}
                                            </small>
                                        ) : (
                                            !loading && !directText && (
                                                <small>
                                                    桌面接单 · 需在 {label} 官方桌面版选择模型并发送。{kinds[kind]}
                                                    能力和剩余额度以客户端为准。
                                                    {kind !== "text" && folder ? "复制的任务中会包含项目保存路径。" : ""}
                                                </small>
                                            )
                                        )}
                                    </>
                                )}
                            </div>
                            <div className="cw-line">
                                <strong>任务</strong>
                                <button disabled={!words} onClick={() => add(words)}>
                                    带入选区文字
                                </button>
                                {kind === "text" && (
                                    <button
                                        onClick={() =>
                                            add("请按剧情拆分镜头。每行仅输出 画面 | 运镜 | 秒数，秒数写正整数，不要标题和解释。")
                                        }
                                    >
                                        拆成分镜
                                    </button>
                                )}
                                {imagesOK && pictures.length > 0 && (
                                    <label>
                                        <input type="checkbox" checked={linked} onChange={(e) => reference(e.target.checked)} />{" "}
                                        发送已选图片 {pictures.length} 张
                                    </label>
                                )}
                            </div>
                            <textarea
                                aria-label="工作任务"
                                value={prompt}
                                rows={4}
                                placeholder="输入任务，或从项目目录带入剧本。参考图需单独勾选。"
                                onChange={(e) => patch({ prompt: e.target.value })}
                            />
                            <div className="cw-line">
                                <button onClick={() => fileRef.current?.click()}>
                                    <ArrowDownToLine />
                                    导入成品
                                </button>
                                {delivery && (
                                    <button title={delivery.dir + "/" + delivery.file} onClick={retrieve}>
                                        取回成品 · {delivery.file.slice(-8)}
                                    </button>
                                )}
                                <input
                                    ref={fileRef}
                                    type="file"
                                    hidden
                                    multiple
                                    accept="image/*,video/*,audio/*,.md,.txt,.srt,.csv"
                                    onChange={(e) => {
                                        const files = Array.from(e.target.files || []);
                                        e.target.value = "";
                                        if (files.length) action(() => insert(files));
                                    }}
                                />
                                <div className="grow" />
                                <button className="cw-run" disabled={disabled} onClick={submit}>
                                    {automatic || directText || relay ? <Play /> : <Copy />}
                                    {taskLabel}
                                </button>
                            </div>
                            <div className="cw-line">
                                <strong>结果</strong>
                                <small>{source}</small>
                                {ticket && <small>待回传 · {ticket}</small>}
                            </div>
                            <textarea
                                aria-label="工作结果"
                                value={result}
                                rows={4}
                                placeholder="确认内容后写入画布。也可以粘贴官方客户端的回复。"
                                onChange={(e) => patch({ result: e.target.value, source: "手动编辑", ticket: undefined })}
                            />
                            <div className="cw-line">
                                <button disabled={!result.trim()} onClick={() => patch({ prompt: result })}>
                                    作为下一条任务
                                </button>
                                <button
                                    disabled={!result.trim()}
                                    onClick={() =>
                                        action(async () => {
                                            close(create(session, center(), result, source || "任务结果"));
                                        })
                                    }
                                >
                                    <FileText />
                                    写入文字节点
                                </button>
                                <button
                                    disabled={!result.trim()}
                                    onClick={() =>
                                        action(async () => {
                                            const rows = parseShots(result, "6");
                                            if (
                                                !rows.length ||
                                                rows.some((r) => r.problem) ||
                                                !result
                                                    .split(/\r?\n/)
                                                    .filter((l) => l.trim())
                                                    .every((l) => l.split(/[|｜\t]/).length === 3)
                                            )
                                                throw Error("请将结果整理成每行三列，画面 | 运镜 | 秒数。");
                                            if (confirm("创建 " + rows.length + " 组竖屏分镜？可一次撤销，不会发起生成。"))
                                                close(addShots(session, center(), rows, "9:16", "按镜头描述生成单幅画面。", []));
                                        })
                                    }
                                >
                                    <Clapperboard />
                                    创建分镜
                                </button>
                            </div>
                        </section>
                    </div>
                </fieldset>
                {busy && (
                    <div className="cw-line cw-foot">
                        <Sparkles />
                        正在处理…
                        <button onClick={() => running.current?.abort()}>
                            <Square />
                            停止
                        </button>
                    </div>
                )}
                {info && (
                    <p className="cw-foot" role="status">
                        {info}
                    </p>
                )}
            </div>
        </CanvasDialog>
    );
}
