import { runLocalCommand, useMemorySelection } from "./project-memory";
import { localCommand, referenceData } from "@workbench/lib/agent/project-memory";
import { addMusicNode } from "../canvas/work/music-node";
import { Music2 } from "lucide-react";
import { nodeOpenPanel } from "@infinite-canvas/plugin-sdk/builtin";
import { executeCommand } from "@workbench/lib/plugins/commands";
import { useVoiceChat } from "./voice-chat";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useMatch } from "react-router-dom";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { PluginError } from "@infinite-canvas/shared/plugins";
import { nanoid } from "nanoid";
import { Textarea } from "@infinite-canvas/plugin-sdk/ui/textarea";
import { ArrowDownLeft, ArrowUp, ArrowUpRight, ChartPie, Gauge, ImagePlus, Square } from "lucide-react";
import { Conversation, ConversationContent, ConversationScrollButton } from "@workbench/components/ai-elements/conversation";
import { Message, MessageContent, MessageResponse } from "@workbench/components/ai-elements/message";
import { Shimmer } from "@workbench/components/ai-elements/shimmer";
import { Tool, ToolHeader } from "@workbench/components/ai-elements/tool";

import { listenForMedia, chooseMedia, mediaIntent } from "./canvas-attachments";
import { useAgentRoute } from "./agent-route";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { getAgentUsage } from "@workbench/lib/agent/agent-chat-usage";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { findGroupModel, useConfigStore } from "@workbench/stores/use-config-store";
import { useAgentStore } from "@workbench/stores/use-agent-store";
import { savingChat, holdChatDraft, useAgentChatStore, type ChatSubmission } from "@workbench/stores/use-agent-chat-store";
import { createChatSubmission, sendAgentMessage } from "@workbench/services/api/agent-chat";
import { AgentChatSettings } from "./agent-chat-settings";
import { AgentChatImages } from "./agent-chat-images";
import { useAgentImages } from "./use-agent-images";
import "./agent-chat.css";

const tokenCountFormat = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

const starterPrompts = ["帮我整理当前画布上的节点", "根据画布内容写一段分镜文案", "用现有图片生成一组风格统一的新图"];

const toolLabels: Record<string, string> = {
    canvas_get_state: "读取画布", canvas_get_nodes: "读取节点详情", canvas_list_models: "查看模型", canvas_apply_ops: "编排画布",
    canvas_create_text_nodes: "创建文本", canvas_create_generation_flow: "创建生成流程",
    generation_get_status: "查看生成进度", prompts_search: "搜索提示词", assets_list: "查看资产", assets_add: "添加资产",
    canvas_list_references: "查看参考图", canvas_insert_media: "插入素材", canvas_view_image: "查看图片",
};

export function AgentChat() {
    const projectId = useMatch("/canvas/:id")!.params.id!;
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const config = useConfigStore((state) => state.config);
    const threadId = useAgentChatStore((state) => state.activeThreadIds[projectId]);
    const thread = useAgentChatStore((state) => state.threads.find((item) => item.id === threadId));
    const storageError = useAgentChatStore((state) => state.storageError);
    const threadLocked = useAgentChatStore((state) => state.receiving.has(threadId) || state.deletions.has(threadId));
    const draftThread = useMemo(() => threadId ?? nanoid(), [projectId, threadId]);
    const run = useAgentChatStore((state) => state.runs.get(draftThread));
    const stream = useAgentChatStore((state) => state.streams.get(draftThread));
    const compacting = stream?.compacting;
    const drafts = useMemo(() => new Map<string, string>(), [projectId]);
    const { images, adding, error: imageError, addImages, removeImage, capture } = useAgentImages(projectId, threadId, draftThread);
    const fileRef = useRef<HTMLInputElement>(null);
    const activeImagePreview = useRef<(() => void) | null>(null);
    const [prompt, setPrompt] = useState("");
    const pending = useRef<ChatSubmission | undefined>(undefined);
    const [notice, setNotice] = useState<{ threadId?: string; text: string }>();
    const saveError = notice?.threadId === draftThread ? notice?.text : undefined;
    const hasDraft = Boolean(prompt || images.length || adding);
    useLayoutEffect(() => { if (threadId && hasDraft) return holdChatDraft(threadId); }, [threadId, hasDraft]);
    const ready = useAgentChatStore((state) => state.ready);
    const items = stream?.items ?? thread?.items;
    const busy = Boolean(run);
    const hasVideo=images.some(file=>file.mimeType.startsWith("video/"));
    const routing = useAgentRoute(projectId, busy||adding, images.length > 0,hasVideo);
    const entry=useRef<HTMLTextAreaElement>(null);
    const focus=()=>requestAnimationFrame(()=>entry.current?.focus({preventScroll:true}));
    useLayoutEffect(()=>listenForMedia(projectId,async files=>{
        const done=await addImages(files);
        if(done){
            routing.modify(hasVideo||files.some(f=>"kind" in f?f.kind==="video":"mimeType" in f?f.mimeType.startsWith("video/"):f.type.startsWith("video/")));
            focus();
        }
        return done;
    }));
    const localRun = run && run.projectId === projectId && (run.threadId === threadId || pending.current?.threadId === run.threadId) ? run : null;
    const saving = Boolean(localRun && !stream);
    // 替换停止按钮，避免按下时的回复结束后，松开鼠标或空格却激活下一轮。
    const actionKey = useMemo(() => localRun ? crypto.randomUUID() : "send", [localRun]);
    const thinking = busy && stream && !items?.some((item) => item.status === "running" && (item.role === "tool" || item.text));
    const usage = useMemo(() => getAgentUsage(items?.flatMap((item) => item.usage ? [item.usage] : []) ?? []), [items]);
    const outputTokensPerSecond = items?.findLast((item) => item.usage)?.outputTokensPerSecond;
    const contextWindow = findGroupModel(config, config.textModel)?.model?.agentSettings?.contextWindow;
    const usageFields = [
        { label: "输入", value: usage.inputTokens, icon: ArrowDownLeft, detail: ["输入总量（包含缓存命中）", usage.cacheReadTokens !== undefined ? `缓存命中：${usage.cacheReadTokens.toLocaleString("zh-CN")} Token` : null, usage.cacheHitRate !== undefined ? `缓存率：${usage.cacheHitRate.toFixed(1)}%` : null].filter(Boolean).join("\n") },
        { label: "输出", value: usage.outputTokens, icon: ArrowUpRight, detail: ["输出总量（包含思考）", usage.reasoningTokens !== undefined ? `思考：${usage.reasoningTokens.toLocaleString("zh-CN")} Token` : null].filter(Boolean).join("\n") },
    ];

    useLayoutEffect(() => {
        pending.current = undefined;
        setNotice((current) => current?.threadId === draftThread ? current : undefined);
        setPrompt(drafts.get(draftThread) ?? "");
    }, [projectId, draftThread, drafts]);
    useLayoutEffect(() => {
        return () => {
            if (prompt) drafts.set(draftThread, prompt);
            else drafts.delete(draftThread);
        };
    }, [prompt, drafts, draftThread]);

    async function openMusic() {
        const context = useAgentStore.getState().canvasContext;
        if (!context?.session || !context.view || context.session.projectId !== projectId || context.signal.aborted) return;
        const { view, session, signal } = context;
        try {
            const nodeId = addMusicNode(session, view.getCenter(), prompt);
            await executeCommand(nodeOpenPanel, { nodeId }, { session, scope: view.scope, signal });
            await view.focusNode(nodeId, signal);
        } catch {
            if (!signal.aborted) setNotice({threadId:draftThread,text:"请从模型工作台打开 Google 音乐。"});
        }
    }
    const memory = useMemorySelection(projectId, draftThread, prompt, routing.image || routing.video, busy || adding, setPrompt);
    const command = localCommand(prompt);
    const draftPrompt = prompt;
    const send = async (spoken?: string) => {
        const prompt = spoken ?? draftPrompt;
        if (spoken) setPrompt(spoken);
        const history = useAgentChatStore.getState();
        if ((!prompt && !images.length) || busy || adding || !ready || history.runs.has(draftThread ?? "") || savingChat(history, projectId) || history.receiving.has(threadId) || history.deletions.has(threadId) || history.activeThreadIds[projectId] !== threadId) return;
        if (localCommand(prompt)) {
            if (images.length) {
                setNotice({threadId:draftThread,text:"记忆指令只处理文字。请先移除附件，或在记忆页提取选中节点。"});
                return;
            }
            if (await runLocalCommand(projectId,prompt)) {
                pending.current=undefined;
                setNotice(undefined);
                setPrompt(old=>old===prompt?"":old);
                memory.reset();
            }
            return;
        }
        if (routing.blocked || (!routing.apiChat && !prompt.trim())) return;
        const references = spoken ? [] : memory.rows;
        if (routing.transfer) { void routing.transfer(prompt + referenceData(references)); return; }
        const intent = !images.length && mediaIntent(prompt, routing.canViewImage, routing.canViewVideo);
        if (intent) {
            setNotice(undefined);
            const added = await addImages(signal=>chooseMedia(projectId, prompt, routing.route, signal, intent));
            if (!added) return;
        }
        const batch = capture();
        if (!batch) return;
        const refs = batch.images;
        if (intent) {
            const video = refs.some(f=>f.mimeType.startsWith("video/"));
            const compatible = refs.every(f=>f.mimeType.startsWith("video/") ? routing.canViewVideo : routing.canViewImage);
            // Keep generation behind the usual explicit action, even if a search matched.
            if (!intent.discuss || !compatible || routing.video || routing.image || entry.current?.value !== prompt) {
                if (intent.edit || routing.video || routing.image) routing.modify(video);
                setNotice({threadId:draftThread,text:"已加入 " + refs.length + " 份参考素材。请核对后发送修改要求。"});
                focus();
                return;
            }
            if (!confirm("将找到的 " + refs.length + " 份原件和问题发给当前对话模型？将使用当前所选额度。\n" + refs.map(f=>f.name).join("\n"))) return;
        }
        const previous = pending.current;
        const unchanged = previous?.item.text === prompt && previous.item.lane === routing.lane && previous.item.images?.length === refs.length && refs.every((image, index) => image.storageKey === previous.item.images![index].storageKey);
        const submission = unchanged ? previous : createChatSubmission(projectId, prompt, refs, draftThread, previous);
        if (routing.lane) submission.item.lane = routing.lane;
        pending.current = submission;
        setNotice(undefined);
        await sendAgentMessage(projectId, prompt, { references, review: routing.review, route: routing.route, model: config.textModel, images: refs, submission, signal: batch.signal, onSaved(state) {
            if (batch.signal.aborted || pending.current !== submission) return;
            pending.current = undefined;
            if (state === "previous") {
                setNotice({ threadId: draftThread, text: "上次消息已在原对话中保存，当前草稿仍在。请核对后再发送。" });
                return;
            }
            memory.reset();
            batch.received();
            setPrompt((value) => value === prompt ? "" : value);
            if (state === "advanced") setNotice({ threadId: submission.threadId, text: "消息已保存，对话已有后续内容，本次未再请求回复。" });
        }, onSaveError(error) {
            if (batch.signal.aborted || pending.current !== submission) return;
            if (error instanceof PluginError && error.code === "PLUGIN_CONFLICT") {
                pending.current = undefined;
                setNotice({ threadId: draftThread, text: "对话已更改，请核对聊天记录和草稿后重新发送。" });
            } else setNotice({ threadId: draftThread, text: "消息尚未确认保存。草稿已保留，请重试发送。" });
        } }).finally(() => { if (routing.route && routing.route.provider !== "key") routing.resetUsage(); });
        if (spoken && !batch.signal.aborted) {
            const current = useAgentChatStore.getState();
            if (current.activeThreadIds[projectId] !== submission.threadId) return;
            const replies = current.threads.find(t=>t.id===submission.threadId)?.items ?? [];
            const index = replies.findIndex(item=>item.id===submission.item.id);
            const incoming = replies.at(-1);
            if(index>=0 && incoming?.role==="assistant" && incoming.status!=="failed" && replies.findLast(item=>item.role==="user")?.id===submission.item.id) return incoming.text;
        }
    };
    const voice = useVoiceChat({
        thread: draftThread, source: routing.voiceSource,
        locked: busy || adding || !ready || !!threadLocked || !!storageError,
        conversation: !routing.blocked && !routing.transfer && !routing.image && !routing.video && !images.length && !prompt.trim(),
        dictate: words=>{setPrompt(old=>old+words);focus()}, submit: send,
    });

    return (
        <>
            <ThreadSwitch projectId={projectId} />
            {!items?.length ? (
                <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 px-5 text-center">
                    <h3 className="text-sm font-medium">描述你想在画布上完成的事情</h3>
                    <div className="flex w-full flex-col gap-1.5">
                        {starterPrompts.map((text) => <Button key={text} type="button" variant="ghost" className="h-auto justify-center whitespace-normal rounded-xl px-3 py-2 text-center text-sm font-normal hover:bg-black/5 dark:hover:bg-white/10" style={{ color: theme.node.muted }} disabled={threadLocked} onClick={() => setPrompt(text)}>{text}</Button>)}
                    </div>
                </div>
            ) : <Conversation className="min-h-0 flex-1">
                <ConversationContent className="gap-5 px-5 py-5">
                    {items.map((item) => item.role === "tool" ? (
                        <Tool key={item.id} className="mb-0" title={item.text}>
                            <ToolHeader type={`tool-${item.toolName}`} state={item.status === "running" ? "input-available" : item.status === "failed" ? "output-error" : "output-available"} title={toolLabels[item.toolName!] ?? "画布操作"} />
                        </Tool>
                    ) : item.role === "user" ? (
                        <Message key={item.id} from="user" className="max-w-[85%]">
                            {item.images?.length ? <AgentChatImages key={`${projectId}:${threadId}`} images={item.images} activePreview={activeImagePreview} /> : null}
                            {item.text ? <MessageContent className="whitespace-pre-wrap break-words leading-7">{item.text}</MessageContent> : null}
                        </Message>
                    ) : item.reviews ? (
                        <details key={item.id} data-agent-reviews="" className="min-w-0 rounded-xl border px-3 py-2 text-xs leading-5" style={{ borderColor: theme.node.stroke }}>
                            <summary className="cursor-pointer" aria-live="polite">{item.text}</summary>
                            {item.reviews.map(({ name, text }) => (
                                <div key={name} className="mt-2 border-t pt-2" style={{ borderColor: theme.node.stroke }}>
                                    <p className="font-medium">{name}</p>
                                    <p className="mt-1 whitespace-pre-wrap break-words text-sm leading-6">{text}</p>
                                </div>
                            ))}
                        </details>
                    ) : item.role === "error" || item.role === "notice" ? (
                        <p key={item.id} role="status" className="text-sm leading-6" style={{ color: theme.node.muted }}>{item.text}</p>
                    ) : item.text ? (
                        <Message key={item.id} from="assistant" className="max-w-full">
                            {item.images?.length ? <AgentChatImages images={item.images} activePreview={activeImagePreview} /> : null}
                            <MessageResponse className="agent-streamdown" isAnimating={item.status === "running"} lineNumbers={false} controls={{ code: { copy: true, download: false }, table: { copy: true, download: false, fullscreen: false } }} translations={{ copyCode: "复制代码", copied: "已复制", copyLink: "复制链接" }}>{item.text}</MessageResponse>
                        </Message>
                    ) : null)}
                    {thinking ? <div role="status" aria-live="polite"><Shimmer className="text-sm">{compacting ? "正在压缩上下文…" : "正在思考…"}</Shimmer></div> : null}
                </ConversationContent>
                <ConversationScrollButton aria-label="回到最新消息" />
            </Conversation>}
            <div className="shrink-0 px-3 pb-3">
                {saveError || storageError ? <p role="alert" className="mb-2 text-xs" style={{ color: theme.node.muted }}>{saveError || "聊天记录暂时无法读取或保存，请检查存储后重试。"}{storageError && <Button type="button" variant="ghost" size="xs" onClick={() => void useAgentChatStore.getState().flush().catch((error) => console.error("[agent] retry chat storage", error))}>重试聊天记录</Button>}</p> : null}
                {usageFields.some(({ value }) => value !== undefined) || outputTokensPerSecond !== undefined || thread?.contextTokens !== undefined ? (
                    <div className="mb-2 flex flex-nowrap items-center justify-center gap-3 whitespace-nowrap px-1 text-xs leading-5 tabular-nums" style={{ color: theme.node.muted }} role="group" aria-label="当前对话用量">
                        {usageFields.map(({ label, value, icon: Icon, detail }) => value === undefined ? null : (
                            <span key={label} className="inline-flex shrink-0 items-center gap-1" aria-label={label} title={`${label}：${value.toLocaleString("zh-CN")} Token\n${detail}`}>
                                <Icon className="size-3.5" aria-hidden="true" />
                                <span>{tokenCountFormat.format(value)}</span>
                            </span>
                        ))}
                        {outputTokensPerSecond !== undefined ? (
                            <span className="inline-flex shrink-0 items-center gap-1" aria-label="输出速度" title="最近一轮每秒输出的 Token 数，包含思考；不计首个输出前的等待和画布操作耗时">
                                <Gauge className="size-3.5" aria-hidden="true" />
                                <span>{outputTokensPerSecond.toFixed(1)} TPS</span>
                            </span>
                        ) : null}
                        {thread?.contextTokens !== undefined ? (
                            <span className="inline-flex shrink-0 items-center gap-1" aria-label="上下文" title={`最近一轮上下文：${thread.contextTokens.toLocaleString("zh-CN")} Token${contextWindow ? ` / ${contextWindow.toLocaleString("zh-CN")} Token` : "（未设置上限）"}\n包含输入、输出、工具与思考，尚未计入新输入。`}>
                                <ChartPie className="size-3.5" aria-hidden="true" />
                                <span>{contextWindow ? `${(thread.contextTokens / contextWindow * 100).toFixed(1)}%` : tokenCountFormat.format(thread.contextTokens)}</span>
                            </span>
                        ) : null}
                    </div>
                ) : null}
                <fieldset disabled={voice.talking} className="min-w-0">{routing.controls}</fieldset>
                {routing.googleMusic && !voice.talking && <button type="button" disabled={busy || adding}
                    className="mb-2 flex w-full items-center gap-2 rounded-lg border px-2 py-1.5 text-xs hover:bg-muted" style={{borderColor:theme.node.stroke}}
                    onClick={() => void openMusic()} title="把输入框的文字带到音乐节点，使用 Google 账号确认生成">
                    <Music2 className="size-3.5" />Google 音乐<span className="ml-auto opacity-75">用订阅配乐 · 不扣 CGER</span>
                </button>}
                {!voice.talking && memory.bar}
                {command && <p role="status" className="px-2 pb-2 text-xs">本机记忆指令 · 不发送给模型</p>}
                {voice.bar}
                {imageError || adding ? <p role="status" className="mb-2 text-xs" style={{ color: theme.node.muted }}>{adding ? "正在查找或添加素材…" : imageError}</p> : null}
                <div className="rounded-2xl border px-3 pb-2 pt-2" style={{ borderColor: theme.node.stroke }} onDragOver={(event) => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); event.stopPropagation(); } }} onDrop={(event) => { if (event.dataTransfer.files.length) { event.preventDefault(); event.stopPropagation(); void addImages(Array.from(event.dataTransfer.files)); } }} onPaste={(event) => { const files = Array.from(event.clipboardData.files).filter((file) => /^(image|video)\//.test(file.type)); if (files.length) { event.preventDefault(); event.stopPropagation(); void addImages(files); } }}>
                    {images.length ? <AgentChatImages key={`${projectId}:${threadId}`} images={images} activePreview={activeImagePreview} onRemove={removeImage} removeDisabled={saving} /> : null}
                    <Textarea ref={entry} className="agent-chat-input" rows={3} readOnly={threadLocked || saving || adding || voice.talking} value={prompt} onChange={(event) => setPrompt(event.target.value)} placeholder={routing.video?"描述想如何参考原片或修改视频…":routing.image ? "写下修改要求，例如把圈内的外套改成深蓝色…" : "告诉我你想做什么…"} aria-label="聊天内容" onKeyDown={(event) => {
                        if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); if (!voice.talking) void send(); }
                    }} />
                    <div className="mt-2 flex items-center gap-2">
                        <input ref={fileRef} type="file" accept="image/*,video/*" multiple hidden onChange={(event) => { void addImages(Array.from(event.target.files!)); event.target.value = ""; }} />
                        <Button type="button" variant="ghost" size="icon-sm" className="agent-panel-action" aria-label="添加图片或视频" title="添加图片或视频，也可粘贴或拖入" disabled={voice.talking || busy || threadLocked || adding || !ready || storageError} onClick={() => fileRef.current?.click()}><ImagePlus className="size-4" /></Button>
                        {voice.button}
                        {routing.apiChat && !voice.talking && <AgentChatSettings />}
                        <span className="min-w-0 flex-1 truncate text-right text-xs opacity-75">{localRun ? "停止" : command ? "本机记忆" : routing.action}</span>
                        <Button key={actionKey} type="button" variant="ghost" size="icon-sm" className="agent-panel-action" aria-label={saving ? "取消发送" : localRun ? "停止回复" : saveError && pending.current ? "重试发送" : command ? "执行记忆指令" : routing.action} disabled={!localRun && (voice.talking || busy || (!command && Boolean(routing.blocked)) || (!routing.apiChat && !prompt.trim()) || (!prompt && !images.length) || adding || !ready || threadLocked)} onClick={localRun ? () => {
                            const history = useAgentChatStore.getState();
                            if (history.runs.get(localRun.threadId) === localRun && history.activeThreadIds[projectId] === threadId && useAgentStore.getState().canvasContext?.snapshot.projectId === projectId) localRun.controller.abort();
                        } : ()=>void send()}>{localRun ? <Square className="size-4" /> : <ArrowUp className="size-4" />}</Button>
                    </div>
                </div>
            </div>
        </>
    );
}

function ThreadSwitch({ projectId }: { projectId: string }) {
    const active = useAgentChatStore((state) => state.activeThreadIds[projectId]);
    const threads = useAgentChatStore((state) => state.threads).filter((t) => t.projectId === projectId);
    const runs = useAgentChatStore((state) => state.runs);
    const saving = useAgentChatStore((state) => Boolean(savingChat(state, projectId)));
    const deletions = useAgentChatStore((state) => state.deletions);
    const activeCount = threads.filter((t) => runs.has(t.id)).length;
    if (!activeCount && threads.length < 2) return null;
    return <div className="flex shrink-0 items-center gap-2 px-4 py-1 text-xs">
        <select className="min-w-0 flex-1 rounded-md bg-transparent px-1 py-1.5" aria-label="切换对话" value={active ?? ""} disabled={saving}
            onChange={(e) => useAgentChatStore.getState().selectThread(projectId, e.target.value)}>
            {!active && <option value="">当前草稿</option>}
            {threads.map((t) => <option key={t.id} value={t.id} disabled={deletions.has(t.id)}>{runs.has(t.id) ? "回复中 · " : ""}{t.title}</option>)}
        </select>
        <span className="shrink-0 opacity-70" role="status">{activeCount ? activeCount + " 个对话处理中" : threads.length + " 个对话"}</span>
    </div>;
}
