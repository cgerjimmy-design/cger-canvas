import { useMemo, useState } from "react";
import { History, ArrowUpRight, BookmarkPlus, Search } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { episodeIndex, continuing, excerptMark, type Evidence } from "@workbench/lib/agent/episode-memory";
import { indexShots } from "../canvas/shots/drama";
import { factText, normalize, sensitive, localCommand, type Book, type Fact } from "@workbench/lib/agent/project-memory";
import { useAgentChatStore, savingChat } from "@workbench/stores/use-agent-chat-store";
import { saveMemory, useProjectMemory } from "@workbench/stores/use-project-memory";
import { useAgentStore } from "@workbench/stores/use-agent-store";
import { CanvasDialog } from "../canvas/canvas-dialog";

type Props = {
    project: string;
    book: Book;
    start?: (value: Fact, id?: string) => void;
    prompt?: string;
    fill?: (value: string) => void;
    disabled?: boolean;
};
export function Episodes({ project, book, start, prompt = "", fill, disabled }: Props) {
    const threads = useAgentChatStore((s) => s.threads);
    const active = useAgentChatStore((s) => s.activeThreadIds[project]);
    const runs = useAgentChatStore((s) => s.runs);
    const saving = useProjectMemory((s) => s.saving);
    const [opened, open] = useState(false);
    const [tab, go] = useState("待确认");
    const [q, search] = useState("");
    const [chosen, select] = useState<Evidence[]>([]);
    const index = useMemo(() => episodeIndex(project, threads, book, active, runs), [project, threads, book, active, runs]);
    // Episode progress only depends on titles and generation metadata. Reading
    // preview coordinates here would expand 10,000 translated nodes per frame,
    // even while the episode panel is closed.
    const showProgress = !!start || opened || continuing.test(prompt);
    const nodes = useAgentStore(({ canvasContext: ctx }) => {
        if (!showProgress || !ctx || ctx.signal.aborted || ctx.snapshot.projectId !== project) return;
        return ctx.session && !ctx.session.signal.aborted ? ctx.session.getMetadataNodes() : ctx.snapshot.nodes;
    });
    const board = useMemo<Evidence[]>(() => {
        if (!nodes) return [];
        const groups = new Map<string, string[]>();
        for (const { node, record } of indexShots(nodes)) {
            const episode = record.episode || "未分集";
            if (sensitive(episode + " " + node.title)) continue;
            const list = groups.get(episode) ?? [];
            const m = node.metadata;
            const status =
                m?.status === "loading" ? "生成中" : m?.status === "error" ? "失败" : m?.storageKey || m?.content ? "已有素材" : "待生成";
            list.push(node.title + " · " + status);
            groups.set(episode, list);
        }
        return [...groups].map(([ep, items]) => ({
            id: "board:" + ep,
            thread: "",
            message: "",
            title: ep + " · 镜头进度",
            text: items.join("\n"),
            sourceTitle: "当前画布",
            kind: "画布",
            source: "画布快照",
            at: Date.now(),
            past: [],
            category: "进度",
            manual: true,
        }));
    }, [nodes]);
    const progress = useMemo(() => [...board, ...index.progress], [board, index]);
    const hits = useMemo(() => {
        const past = index.recommend(prompt);
        if (!continuing.test(prompt) || prompt.includes(excerptMark)) return past;
        const ep = prompt.match(/第\s*[零〇一二三四五六七八九十百两\d]+\s*集|ep\s*\d+/i)?.[0];
        return [...board.filter((r) => !ep || normalize(r.title).includes(normalize(ep))), ...past];
    }, [index, prompt, board]);
    const excluded = !!active && book.excluded?.includes(active);
    const matches = useMemo(() => {
        if (!opened) return [];
        if (tab === "查原话") return index.find(q);
        const all = tab === "本轮相关" ? hits : tab === "待确认" ? index.decisions : progress;
        const needle = normalize(q);
        return all.filter((r) => !needle || normalize(r.title + "\n" + r.text + "\n" + r.sourceTitle).includes(needle));
    }, [index, q, tab, hits, opened, progress]);
    function close() {
        open(false);
        select([]);
        search("");
    }
    function show() {
        go(hits.length ? "本轮相关" : index.decisions.length ? "待确认" : "上次进度");
        open(true);
    }
    async function toggle() {
        const next = new Set(book.excluded);
        if (excluded) next.delete(active);
        else next.add(active);
        try {
            await saveMemory(project, book, { excluded: [...next] });
        } catch {
            toast.error("本次设置未保存，请重新核对。");
        }
    }
    function visit(r: Evidence) {
        const state = useAgentChatStore.getState();
        if (
            savingChat(state, project) ||
            state.deletions.has(r.thread) ||
            !state.threads.some((t) => t.projectId === project && t.id === r.thread && t.items.some((i) => i.id === r.message))
        ) {
            toast.error("原对话已变化，请重新打开。");
            return;
        }
        close();
        state.selectThread(project, r.thread);
        useAgentStore.getState().setAgentState({ activeTab: "chat" });
    }
    function insert() {
        const valid = new Set([...progress, ...index.decisions, ...index.find("")]);
        if (chosen.some((r) => !valid.has(r))) {
            select([]);
            toast.error("对话来源有变化，请重新勾选。");
            return;
        }
        const excerpts = chosen.map((r) => ({ 来源: r.kind, 摘录: factText(r) }));
        fill?.([prompt, excerptMark, JSON.stringify(excerpts)].filter(Boolean).join("\n"));
        close();
    }
    if (fill && (!prompt.trim() || localCommand(prompt) || (!hits.length && !opened))) return null;
    return (
        <>
            {start ? (
                <div className="mt-3 rounded-lg border p-2 text-xs">
                    <button type="button" className="flex w-full items-center gap-2 px-1 py-1.5 text-left" onClick={show}>
                        <History className="size-4" />
                        <strong className="grow">跨对话记忆</strong>
                        {progress.length} 段进度 · {index.decisions.length} 条待确认
                    </button>
                    <p className="py-1 leading-5 opacity-70">本机整理本项目的定稿要求、上次进度与原话。未确认的摘录不会自动发送。</p>
                    {active && (
                        <button type="button" disabled={saving} className="py-1 underline" onClick={toggle}>
                            {excluded ? "恢复整理当前对话" : "不从当前对话提取"}
                        </button>
                    )}
                </div>
            ) : (
                <button
                    type="button"
                    className="mb-1 flex w-full items-center gap-1.5 rounded-lg px-1 py-1 text-left text-xs hover:bg-muted"
                    disabled={disabled || saving}
                    onClick={show}
                >
                    <History className="size-3.5" />
                    {hits.length} 条跨对话线索 · 勾选后加入草稿
                </button>
            )}
            {opened && (
                <CanvasDialog title="跨对话记忆" width={550} open onClose={close}>
                    <div className="memory-panel space-y-3 text-sm" onWheel={(e) => e.stopPropagation()}>
                        <p className="text-xs leading-5 opacity-75">
                            {fill
                                ? "只把勾选的摘录放入输入框，核对后再发送。"
                                : "自动整理用户要求，进度还会标出助手待核实的记录。核对后再保存为长期记忆。"}{" "}
                            删除源对话会移除摘录，已确认的记忆单独保留。
                        </p>
                        <div className="flex flex-wrap gap-1">
                            {[...(hits.length ? ["本轮相关"] : []), "待确认", "上次进度", "查原话"].map((t) => (
                                <Button
                                    key={t}
                                    size="sm"
                                    variant={tab === t ? "secondary" : "ghost"}
                                    aria-pressed={tab === t}
                                    onClick={() => go(t)}
                                >
                                    {t}
                                </Button>
                            ))}
                        </div>
                        <label className="flex items-center gap-2 rounded-lg border px-2">
                            <Search className="size-4 opacity-60" />
                            <input
                                className="h-9 w-full bg-transparent"
                                aria-label="搜索对话摘录"
                                placeholder="搜索本项目的对话摘录"
                                value={q}
                                onChange={(e) => search(e.target.value)}
                            />
                        </label>
                        <div className="max-h-[47dvh] overflow-auto">
                            {!matches.length && <p className="py-5 text-center text-xs opacity-60">没有匹配的摘录。</p>}
                            {matches.map((r) => {
                                const old = r.kind === "决定" || r.kind === "画布" ? index.facts.get(normalize(r.title)) : undefined;
                                const text = (
                                    <span className="min-w-0 flex-1">
                                        <strong>{r.title}</strong>
                                        <span className="block whitespace-pre-wrap py-1 leading-6">{r.text !== r.title ? r.text : ""}</span>
                                    </span>
                                );
                                return (
                                    <div key={r.id} className="border-b py-3">
                                        <div className="mb-1 flex items-center gap-2 text-xs opacity-70">
                                            <span>{r.kind}</span>
                                            <span>{new Date(r.at).toLocaleString("zh-CN")}</span>
                                            <span className="min-w-0 flex-1 truncate">{r.sourceTitle}</span>
                                        </div>
                                        {fill ? (
                                            <label className="flex cursor-pointer items-start gap-2">
                                                <input
                                                    type="checkbox"
                                                    className="mt-1"
                                                    checked={chosen.includes(r)}
                                                    onChange={(e) =>
                                                        select(e.target.checked ? [...chosen, r] : chosen.filter((v) => v !== r))
                                                    }
                                                />
                                                {text}
                                            </label>
                                        ) : (
                                            text
                                        )}
                                        {old && old.text !== r.text && (
                                            <p className="mb-2 rounded-md bg-muted p-2 text-xs">已有定稿 · {old.text}</p>
                                        )}
                                        {start && (
                                            <div className="flex flex-wrap gap-1">
                                                {r.thread && (
                                                    <Button variant="ghost" size="xs" onClick={() => visit(r)}>
                                                        回到原对话
                                                        <ArrowUpRight />
                                                    </Button>
                                                )}
                                                <Button
                                                    variant="outline"
                                                    size="xs"
                                                    disabled={saving}
                                                    onClick={() => {
                                                        close();
                                                        start(
                                                            {
                                                                title:
                                                                    r.kind === "进度" || r.kind === "原话"
                                                                        ? r.title + " · " + r.source
                                                                        : r.title,
                                                                text: r.text,
                                                                category: old?.category ?? r.category,
                                                                at: Date.now(),
                                                                source: r.source,
                                                                manual: old?.manual ?? true,
                                                            },
                                                            old?.id,
                                                        );
                                                    }}
                                                >
                                                    <BookmarkPlus />
                                                    {old ? "核对并修订" : "核对后记住"}
                                                </Button>
                                            </div>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                        {fill && (
                            <div className="flex justify-end">
                                <Button disabled={!chosen.length || disabled} onClick={insert}>
                                    放入草稿 · {chosen.length}
                                </Button>
                            </div>
                        )}
                    </div>
                </CanvasDialog>
            )}
        </>
    );
}
