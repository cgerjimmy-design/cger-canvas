import { collaborationModes, handoffPlan, type CollaborationMode } from "@workbench/lib/agent/collaboration";
import { agentWorkflow } from "@workbench/stores/use-agent-workflow";
import { useSubscriptionEffort } from "../canvas/work/subscription-effort";
import { SubscriptionHelp } from "../canvas/work/subscription-help";
import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { CanvasSegments } from "../canvas/canvas-segments";
import { clients, hasHost, post, isSubscription, subscriptionNames, type SubscriptionClient, type Catalog } from "../canvas/work/bridge";
import { useAgentStore } from "@workbench/stores/use-agent-store";
import { findGroupModel, getModelConfigIssue, useConfigStore } from "@workbench/stores/use-config-store";
import { ModelPicker } from "../model-picker";
import { isCgerUrl } from "@workbench/lib/model-utils";
import { syncCatalog, useCatalogSync } from "@workbench/stores/use-catalog-sync";
import type { AgentRoute } from "@workbench/services/api/agent-direct";

type Client = (typeof clients)[number][0];
type Source = "subscription" | "key" | "desktop";
type Kind = "text" | "image" | "video";
const selectClass = "h-8 min-w-0 truncate rounded-md px-1 text-xs bg-transparent hover:bg-muted";
function message(e: unknown) {
    return e instanceof Error ? e.message : typeof e === "string" ? e : "无法连接官方客户端，请刷新。";
}

export function useAgentRoute(project: string, busy: boolean, hasImages: boolean, hasVideo: boolean) {
    const open = useAgentStore((s) => s.panelOpen && s.activeTab === "chat");
    const config = useConfigStore((s) => s.config);
    const update = useConfigStore((s) => s.updateConfig);
    const [source, setSource] = useState<Source>(hasHost ? "subscription" : "key");
    const [provider, choose] = useState<SubscriptionClient>("codex");
    const [desktop, setDesktop] = useState<Client>("claude");
    const [kind, setKind] = useState<Kind>("text");
    const [mode, setMode] = useState<CollaborationMode>("solo");
    const [catalog, list] = useState<Catalog>();
    const [error, warn] = useState("");
    const [version, reload] = useState(0);
    const [model, select] = useState("");
    const [videoModel, pickVideo] = useState(config.videoModel);
    const [imageModel, pick] = useState(config.imageModel);
    const [manual, show] = useState("");
    const [installed, found] = useState<string[]>([]);
    const key = source === "key",
        sub = source === "subscription",
        handoff = source === "desktop";
    const image = kind === "image",
        video = kind === "video";
    useEffect(() => {
        if (!open || !sub) return;
        const c = new AbortController();
        list(undefined);
        warn("");
        void post<Catalog>(project, "catalog", { provider }, c.signal)
            .then((value) => {
                if (c.signal.aborted) return;
                if (!value.models.length) throw Error("此账号没有返回模型，请在官方客户端检查订阅与登录。");
                list(value);
                select((old) =>
                    value.models.some((m) => m.id === old)
                        ? old
                        : (value.models.find((m) => m.primary) || value.models[0])?.id || "",
                );
            })
            .catch((e) => {
                if (!c.signal.aborted) warn(message(e));
            });
        return () => c.abort();
    }, [open, sub, provider, project, version]);
    useEffect(() => {
        if (!open || !handoff || !hasHost) return;
        void post<string[]>(project, "desktops")
            .then(found)
            .catch(() => found([]));
    }, [open, handoff, project]);
    useEffect(() => show(""), [source, desktop]);
    const fit = catalog?.models.find((m) => m.id === model);
    const effort = useSubscriptionEffort(provider, fit);
    const apiModel = video ? videoModel : image ? imageModel : config.textModel;
    const api = findGroupModel(config, apiModel);
    const group = api?.group;
    const status = useCatalogSync((s) => (group ? s[group.id] : undefined));
    const refreshable = api && isCgerUrl(api.channel.baseUrl);
    const issue = key ? getModelConfigIssue(config, apiModel)?.message : "";
    const plain = key && kind === "text" && api?.model?.scriptId === "cger-text";
    const videoWarning =
        !handoff && hasVideo && !(key && (video || (kind === "text" && api?.model?.scriptId === "gemini-text")))
            ? "此线路不能读视频。可在 Key 下选视频参考，或用支持视频的 Gemini 原生对话。"
            : "";
    const blocked =
        videoWarning ||
        (plain && hasImages ? "CGER 文字协议不接收附件。请选改图、视频参考或支持看图的官方订阅。" : "") ||
        (key
            ? issue || (!api || api.model?.capability !== kind ? "请选择对应类型的模型。" : "")
            : sub
              ? error ||
                catalog?.blocked ||
                (!fit ? "正在读取订阅模型…" : hasImages && !fit.vision ? "此模型不接收图片，请切换支持看图的模型。" : "")
              : "");
    const route: AgentRoute | undefined = key
        ? image || video
            ? { provider: "key", kind, model: apiModel }
            : plain
              ? { provider: "key", kind: "text", model: apiModel }
              : undefined
        : sub
          ? { provider, kind, model, effort: effort.value }
          : undefined;
    const lane = route ? route.provider + "/" + route.kind : undefined;
    const limit = catalog?.windows
        ?.map(
            (w) =>
                (w.minutes % 1440 === 0
                    ? w.minutes / 1440 + " 天"
                    : w.minutes % 60 === 0
                      ? w.minutes / 60 + " 小时"
                      : w.minutes + " 分钟") +
                "剩余 " +
                w.remaining +
                "%",
        )
        .join(" · ");
    const hint = key
        ? image || video
            ? "创建连线草稿，在节点确认生成后按 Key 计费。"
            : plain
              ? "CGER 余额 · 纯文字对话与素材查找"
              : (refreshable ? "CGER 余额" : "渠道 Key") + " · 画布工具可用"
        : sub
          ? [
                catalog?.plan?.toUpperCase(),
                catalog?.models.length ? catalog.models.length + " 个模型" : "",
                image ? "图片额度以客户端为准" : limit,
                provider === "doubao" ? "接单中 · 对话会保留上下文，切换项目请另开对话" : "使用官方订阅",
            ]
                .filter(Boolean)
                .join(" · ")
          : !hasHost && desktop === "minimax"
            ? "任务复制到 MiniMax Code 后需粘贴" +
              (hasImages ? "并手动附上素材" : "") +
              "，由桌面端确认发送及使用额度。连接 MCP 后可直接在 MiniMax 操作画布。"
            : "只复制文字，在官方桌面端粘贴" + (hasImages ? "并手动附图" : "") + "后发送。";
    const [, title, url] = clients.find((c) => c[0] === desktop)!;
    const action = handoff
        ? "复制任务" + (installed.includes(desktop) ? "并打开 " + title : "")
        : video
          ? "创建视频参考节点"
          : image
            ? key
                ? "创建改图节点"
                : hasImages
                  ? "用订阅改图"
                  : "用订阅生图"
            : "发送消息";
    const review = mode === "solo" || image || video || handoff ? undefined : mode;
    const rounds = review === "swarm" ? "蜂群每轮 4 次" : review === "debate" ? "红白对抗每轮 3 次" : "";
    async function transfer(prompt: string) {
        try {
            const workflow = await agentWorkflow();
            await navigator.clipboard.writeText([prompt, workflow, handoffPlan(mode)].filter(Boolean).join("\n\n"));
            const opened =
                installed.includes(desktop) && (await post<boolean>(project, "open", { provider: desktop }).catch(() => false));
            show((workflow ? "已复制任务与工作流。" : "文字已复制。") + (opened ? "" : "请打开 " + title + "，") + "粘贴" + (hasImages ? "、附图" : "") + "并确认发送。");
        } catch {
            show("未能写入剪贴板，请手动复制。");
        }
    }
    const controls = (
        <fieldset disabled={busy} className="mb-2 grid min-w-0 gap-1.5 text-xs" aria-label="Agent 模型">
            <div className="flex flex-wrap items-center justify-between gap-1">
                <CanvasSegments<Source>
                    label="额度来源"
                    compact
                    value={source}
                    options={[
                        ...(hasHost ? [{ value: "subscription" as const, label: "官方订阅" }] : []),
                        { value: "key", label: "CGER / Key" },
                        { value: "desktop", label: "桌面转交" },
                    ]}
                    onChange={(s) => {
                        setSource(s);
                        if (s !== "key" && (video || provider !== "codex")) setKind("text");
                        if (s === "key" && hasVideo) setKind("video");
                    }}
                />
                {!handoff && (
                    <CanvasSegments<Kind>
                        label="任务类型"
                        compact
                        value={kind}
                        options={[
                            { value: "text", label: "对话" },
                            ...(key ? [{ value: "video" as const, label: "视频参考" }] : []),
                            { value: "image", label: hasImages ? "改图" : "生图", disabled: sub && provider !== "codex" },
                        ]}
                        onChange={setKind}
                    />
                )}
            </div>
            <div className="flex min-w-0 items-center gap-1">
                {sub && (
                    <>
                        <select
                            className={selectClass + " max-w-[40%]"}
                            aria-label="官方客户端"
                            value={provider}
                            onChange={(e) => {
                                const next = clients.find(([id]) => id === e.target.value)?.[0];
                                if (!next) return;
                                if (!isSubscription(next)) {
                                    setDesktop(next);
                                    setSource("desktop");
                                    setKind("text");
                                    return;
                                }
                                warn("");
                                choose(next);
                                list(undefined);
                                select("");
                                if (e.target.value !== "codex") setKind("text");
                            }}
                        >
                            {Object.entries(subscriptionNames).map(([id, label]) => (
                                <option key={id} value={id}>{label}</option>
                            ))}
                            <optgroup label="官方桌面转交">
                                {clients
                                    .filter(([id]) => !isSubscription(id))
                                    .map(([id, name]) => (
                                        <option key={id} value={id}>
                                            {name}
                                        </option>
                                    ))}
                            </optgroup>
                        </select>
                        <select
                            className={selectClass + " flex-1 font-medium"}
                            aria-label="Agent 订阅模型"
                            value={model}
                            disabled={!catalog?.models.length}
                            onChange={(e) => select(e.target.value)}
                        >
                            {!catalog?.models.length && <option value="">{error ? "暂不可用" : "读取模型…"}</option>}
                            {catalog?.models.map((m) => (
                                <option key={m.id} value={m.id}>
                                    {m.label}
                                </option>
                            ))}
                        </select>
                        <button
                            className="rounded p-1.5 hover:bg-muted"
                            title="刷新订阅"
                            aria-label="刷新订阅"
                            onClick={() => reload((n) => n + 1)}
                        >
                            <RefreshCw className="size-3.5" />
                        </button>
                    </>
                )}
                {key && (
                    <>
                        <div className="min-w-0 flex-1">
                            <ModelPicker
                                config={config}
                                capability={kind}
                                fullWidth
                                value={apiModel}
                                onChange={(v) => (video ? pickVideo(v) : image ? pick(v) : update("textModel", v))}
                                className="!min-w-0 !border-0 !px-1 !shadow-none"
                            />
                        </div>
                        {refreshable && group && (
                            <button
                                className="rounded p-1.5 hover:bg-muted"
                                aria-label="刷新 Key 模型"
                                title="刷新 Key 模型"
                                disabled={status?.kind === "busy"}
                                onClick={() => void syncCatalog(group.id)}
                            >
                                <RefreshCw className="size-3.5" />
                            </button>
                        )}
                        <button
                            className="rounded px-1.5 py-1 hover:bg-muted"
                            onClick={() => useConfigStore.getState().openConfigDialog()}
                        >
                            渠道设置
                        </button>
                    </>
                )}
                {handoff && (
                    <>
                        <select
                            className={selectClass + " flex-1"}
                            aria-label="桌面客户端"
                            value={desktop}
                            onChange={(e) => setDesktop(e.target.value as Client)}
                        >
                            {clients.filter(([id]) => !hasHost || (id !== "minimax" && id !== "doubao")).map(([id, name]) => (
                                <option key={id} value={id}>
                                    {name}
                                    {installed.includes(id) ? " · 已安装" : ""}
                                </option>
                            ))}
                        </select>
                        {desktop === "minimax" && (
                            <button
                                type="button"
                                className="shrink-0 rounded-md px-2 py-1 hover:bg-muted"
                                onClick={() => useAgentStore.getState().setAgentState({ activeTab: "mcp" })}
                            >
                                连接画布 MCP
                            </button>
                        )}
                        <a href={url} target="_blank" rel="noreferrer" className="underline">
                            官方入口
                        </a>
                    </>
                )}
            </div>
            {sub && effort.control}
            {(handoff || kind === "text") && (
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <CanvasSegments<CollaborationMode> label="协作方式" compact value={mode} options={collaborationModes} onChange={setMode} />
                    {mode !== "solo" && (
                        <span className="text-[11px] leading-4 opacity-85">
                            {handoff ? "仅复制分工提示，由桌面端执行" : mode === "swarm" ? "3 路独立评议 + 1 次汇总" : "白方提案 → 红方质询 → 裁决"}
                        </span>
                    )}
                </div>
            )}
            {sub && error ? (
                <SubscriptionHelp
                    key={provider}
                    project={project}
                    provider={provider}
                    error={error}
                    retry={() => reload((n) => n + 1)}
                    handoff={provider === "minimax" || provider === "doubao" ? undefined : () => {
                        setDesktop(provider);
                        setSource("desktop");
                    }}
                />
            ) : (
                <div role="status" className="px-1 text-[11px] leading-4 opacity-80">
                    {blocked || manual || hint}
                    {key && api?.model?.catalog?.fee ? " · " + api.model.catalog.fee : ""}
                    {review && !blocked && <div>同一模型 · {rounds}调用，分别使用额度{key && !plain ? "。工具和压缩另计" : ""}</div>}
                    {key && status?.kind === "error" && <div>{status.text}</div>}
                </div>
            )}
        </fieldset>
    );
    return {
        controls,
        googleMusic: (sub && provider === "antigravity" && kind === "text") || (handoff && desktop === "antigravity"),
        review,
        voiceSource: (sub
            ? "使用 " + subscriptionNames[provider] + " 官方订阅 · " + (fit?.label || model)
            : (refreshable ? "按 CGER 余额计费" : "按所选渠道 Key 计费") + " · " + (api?.model?.name || apiModel)) + (rounds ? "，" + rounds + "调用，分别使用额度" : ""),
        route,
        lane,
        blocked,
        action,
        image,
        apiChat: key && !image && !video && !plain,
        video,
        transfer: handoff ? transfer : null,
        modify: (isVideo: boolean) => {
            if (isVideo) setKind(key ? "video" : "text");
            else if (!sub || provider === "codex") setKind("image");
        },
        canViewImage: sub
            ? !!fit?.vision && provider === "codex"
            : key && findGroupModel(config, config.textModel)?.model?.scriptId === "gemini-text",
        canViewVideo: key && findGroupModel(config, config.textModel)?.model?.scriptId === "gemini-text",
        resetUsage: () => reload((n) => n + 1),
    };
}
