import { useEffect, useMemo, useState, type UIEvent } from "react";
import { Bookmark, Check, ChevronRight, History, Pencil, Plus, Search, Trash2, X } from "lucide-react";
import { nanoid } from "nanoid";
import { toast } from "sonner";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { useAgentStore } from "@workbench/stores/use-agent-store";
import { useAgentChatStore } from "@workbench/stores/use-agent-chat-store";
import { loadMemory, saveMemory, useProjectMemory } from "@workbench/stores/use-project-memory";
import {
    categories,
    draftFact,
    factText,
    localCommand,
    normalize,
    sensitive,
    upsert,
    type Book,
    type Fact,
    type Memory,
} from "@workbench/lib/agent/project-memory";
import { CanvasDialog } from "../canvas/canvas-dialog";
import { excerptMark } from "@workbench/lib/agent/episode-memory";
import { Episodes } from "./episode-memory";
import "./project-memory.css";

function issue(error: unknown) {
    toast.error(error instanceof Error ? error.message : "无法操作记忆，请重试。");
}

export async function runLocalCommand(project: string, text: string) {
    const cmd = localCommand(text);
    if (!cmd) return false;
    const { book, project: id, status } = useProjectMemory.getState();
    if (id !== project || status !== "ready") {
        toast.error("请先在记忆页重新读取本机数据。未向模型发送。");
        return false;
    }
    try {
        if (cmd.action === "search") {
            useProjectMemory.setState({ query: cmd.body });
            useAgentStore.getState().setAgentState({ activeTab: "memory" });
        } else if (cmd.action === "forget") {
            const match = book.rows.find((r) => normalize(r.title) === normalize(cmd.body));
            if (!match) {
                toast.error("请给出完整标题，或进入记忆页选择删除。");
                return false;
            }
            if (!confirm("删除「" + match.title + "」及全部旧版？已发送的对话不受影响。")) return false;
            await saveMemory(project, book, { rows: book.rows.filter((r) => r !== match) });
            toast.success("已删除这条项目记忆。");
        } else {
            const fact = draftFact(cmd.body, "聊天指令");
            const match = book.rows.find((r) => normalize(r.title) === normalize(fact.title));
            if (match) {
                fact.manual = match.manual;
                fact.category = match.category;
            }
            const rows = upsert(book.rows, fact, match?.id ?? nanoid());
            if (rows === book.rows) {
                toast.info("这条记忆已保存，无需重复添加。");
                return true;
            }
            if (match && !confirm("替换「" + match.title + "」？旧版仍可在记忆页恢复。\n" + match.text + "\n→ " + fact.text)) return false;
            await saveMemory(project, book, { rows });
            toast.success(
                "已记住「" + fact.title + "」。仅保存在本机，" + (book.auto && !fact.manual ? "相关对话将自动勾选。" : "需要时手动勾选。"),
            );
        }
        return true;
    } catch (e) {
        issue(e);
        return false;
    }
}

// Render progressively as the user scrolls. Search and ranking always use the full index.
function useVisibleRows(rows: Memory[]) {
    const [end, extend] = useState(32);
    // Dialog content mounts through a portal. Handle scrolling on the list itself
    // so a late mount cannot leave checked references outside the visible list.
    const more = end < rows.length;
    const showMore = () => extend(Math.min(rows.length, end + 32));
    function onScroll({ currentTarget: list }: UIEvent<HTMLElement>) {
        if (more && list.scrollHeight - list.scrollTop - list.clientHeight <= 160) showMore();
    }
    return {
        visible: rows.slice(0, end),
        onScroll,
        more: more ? (
            <button type="button" className="w-full rounded-lg py-2 text-xs hover:bg-muted" onClick={showMore}>
                显示更多记忆（已显示 {end} / {rows.length}）
            </button>
        ) : null,
    };
}

function Retry({ project }: { project: string }) {
    return (
        <p role="alert" className="p-2 text-xs">
            本机记忆读取失败，本轮不引用。
            <button className="underline" onClick={() => void loadMemory(project, true)}>
                重新读取
            </button>
        </p>
    );
}

export function MemoryPanel({ project }: { project: string }) {
    const state = useProjectMemory();
    const { book, index, query, saving } = state;
    const [draft, edit] = useState<{ id: string; value: Fact; base: Book }>();
    const [filter, filterBy] = useState("");
    const [extract, showExtract] = useState(false);
    const items = useAgentChatStore((s) => s.threads.find((t) => t.projectId === project && t.id === s.activeThreadIds[project])?.items);
    const context = useAgentStore((s) => s.canvasContext);
    const candidates = useMemo(() => {
        if (!extract) return [];
        const suggestions = new Map<string, Fact>();
        const add = (s: string, origin: string, title = "") => {
            const value = s.trim();
            if (!value || sensitive(title + "\n" + value) || book.rows.some((r) => r.text === value)) return;
            suggestions.set(value, draftFact(value, origin, title));
        };
        for (const item of book.excluded?.includes(useAgentChatStore.getState().activeThreadIds[project]) ? [] : items ?? [])
            if (item.role === "user" && !sensitive(item.text) && !item.text.includes(excerptMark))
                for (const line of item.text.split(/\n/))
                    if (/定稿|确定用|确认用|最终版|锁定|统一|以后都|后续都|下一步|沿用|固定为|改为|改成|不要再/.test(line))
                        add(line, "对话摘录");
        const snap = context?.snapshot;
        if (snap?.projectId === project)
            for (const node of snap.nodes) {
                if (!snap.selectedNodeIds.includes(node.id)) continue;
                const content = node.type === "text" ? node.metadata?.content : node.metadata?.composerContent || node.metadata?.prompt;
                if (typeof content === "string") add(content, "选中节点", node.title || "");
            }
        return [...suggestions.values()].reverse();
    }, [extract, context, items, project, book]);
    const list = useMemo(() => index.find(query).filter((r) => !filter || r.category === filter), [index, query, filter]);
    const { visible, more, onScroll } = useVisibleRows(list);
    if (state.project !== project || state.status === "loading") return <p className="p-4 text-sm">正在读取项目记忆…</p>;
    if (state.status === "failed") return <Retry project={project} />;
    function start(value: Fact, id = nanoid()) {
        edit({ id, value, base: book });
    }
    function patch(value: Partial<Fact>) {
        if (draft) edit({ ...draft, value: { ...draft.value, ...value } });
    }
    async function change(update: Partial<Pick<Book, "auto" | "rows">>) {
        try {
            await saveMemory(project, book, update);
            return true;
        } catch (e) {
            issue(e);
            return false;
        }
    }
    async function commit() {
        if (!draft) return;
        if (draft.base !== book) return toast.error("记忆已更新，请核对后重新编辑。");
        try {
            const rows = upsert(book.rows, draft.value, draft.id);
            if (rows !== book.rows && !(await change({ rows }))) return;
            edit(undefined);
            showExtract(false);
            filterBy("");
            useProjectMemory.setState({ query: "" });
            toast.success("已确认，保存在本机当前项目。");
        } catch (e) {
            issue(e);
        }
    }
    const old = book.rows.find((r) => r.id === draft?.id);
    return (
        <section onScroll={onScroll} data-project-memory="" className="memory-panel min-h-0 flex-1 overflow-y-auto px-4 py-4 text-sm">
            <div className="flex items-center justify-between gap-2">
                <h3 className="font-semibold">
                    项目记忆 <span className="ml-1 text-xs font-normal opacity-60">{book.rows.length} 条</span>
                </h3>
                <Button size="sm" disabled={saving} onClick={() => start(draftFact("", "手动填写"))}>
                    <Plus />
                    新记忆
                </Button>
            </div>
            <label className="mt-4 flex items-center gap-2">
                <input type="checkbox" checked={book.auto} disabled={saving} onChange={(e) => void change({ auto: e.target.checked })} />
                对话自动勾选相关记忆
            </label>
            <p className="mt-1 text-xs leading-5 opacity-70">记忆存于本机。勾选的内容会发给所选模型，生图和视频需手动带入。</p>
            <Episodes project={project} book={book} start={start} />
            <button
                className="my-3 flex w-full items-center justify-between rounded-lg border px-3 py-2 text-xs"
                aria-expanded={extract}
                onClick={() => showExtract(!extract)}
            >
                从当前对话和选中节点提取
                <ChevronRight className={extract ? "size-4 rotate-90" : "size-4"} />
            </button>
            {extract && (
                <div className="mb-3 space-y-2 text-xs">
                    {candidates.length ? (
                        candidates.map((c) => (
                            <button key={c.text} onClick={() => start(c)} className="w-full rounded-lg border p-2 text-left hover:bg-muted">
                                <b>{c.source} · 核对后保存</b>
                                <span className="mt-1 line-clamp-3 break-all">{c.text}</span>
                            </button>
                        ))
                    ) : (
                        <p className="leading-5 opacity-70">
                            未找到可摘录的定稿要求。可以先选中画布中的文本或带提示词的节点。这里只读取文字。
                        </p>
                    )}
                </div>
            )}
            {!!book.rows.length && (
                <>
                    <label className="flex items-center gap-2 rounded-lg border px-2">
                        <Search className="size-4 opacity-60" />
                        <input
                            className="h-9 w-full min-w-0 bg-transparent outline-none"
                            aria-label="搜索项目记忆"
                            placeholder="搜角色、集数、制作要求"
                            value={query}
                            onChange={(e) => useProjectMemory.setState({ query: e.target.value })}
                        />
                        {query && (
                            <button aria-label="清空搜索" onClick={() => useProjectMemory.setState({ query: "" })}>
                                <X className="size-4" />
                            </button>
                        )}
                    </label>
                    <div className="my-3 flex flex-wrap gap-1">
                        {["", ...categories.filter((c) => book.rows.some((r) => r.category === c))].map((c) => (
                            <button
                                key={c}
                                aria-pressed={c === filter}
                                className="rounded-full px-2.5 py-1 text-xs opacity-75 hover:bg-muted aria-pressed:bg-muted aria-pressed:opacity-100"
                                onClick={() => filterBy(c)}
                            >
                                {c || "全部"}
                            </button>
                        ))}
                    </div>
                </>
            )}
            {!book.rows.length ? (
                <div className="my-6 space-y-2 rounded-xl border border-dashed p-4 text-xs leading-5">
                    <p className="text-sm font-medium">把定稿带到下一次对话</p>
                    <p>在聊天框输入「记住：林夏·服装：深蓝风衣，左袖缺一颗扣子」即可保存，不调用模型。</p>
                    <p className="opacity-70">
                        同名更新会保留旧版。可用「查记忆 林夏」或「忘记 林夏·服装」。请勿保存账号、密钥或私密链接。
                    </p>
                </div>
            ) : !list.length ? (
                <p className="mt-6 text-center opacity-60">没有匹配的记忆</p>
            ) : null}
            {visible.map((r) => (
                <article key={r.id} className="mb-3 rounded-xl border p-3">
                    <div className="flex items-center gap-1">
                        <span className="min-w-0 flex-1 break-all font-medium">{r.title}</span>
                        <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={"编辑 " + r.title}
                            onClick={() => start({ ...r, source: "手动修订" }, r.id)}
                        >
                            <Pencil />
                        </Button>
                        <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={"删除 " + r.title}
                            disabled={saving}
                            onClick={() => {
                                if (confirm("删除「" + r.title + "」和全部历史版本？原聊天与节点内容会保留。"))
                                    void change({ rows: book.rows.filter((v) => v !== r) });
                            }}
                        >
                            <Trash2 />
                        </Button>
                    </div>
                    {r.title !== r.text && <p className="my-1 whitespace-pre-wrap break-words leading-6">{r.text}</p>}
                    <p className="mt-2 text-xs opacity-60">
                        {r.category} · {r.source} · {new Date(r.at).toLocaleDateString("zh-CN")}
                        {r.manual ? " · 仅手选" : ""}
                    </p>
                    {!!r.past.length && (
                        <details className="mt-2 text-xs">
                            <summary className="cursor-pointer">
                                <History className="mr-1 inline size-3" />
                                旧版记录 · {r.past.length}
                            </summary>
                            {r.past.map((p, i) => (
                                <div key={i} className="mt-2 break-all border-t pt-2">
                                    <p className="opacity-70">
                                        {new Date(p.at).toLocaleString("zh-CN")} · {p.source}
                                    </p>
                                    <p className="my-1 whitespace-pre-wrap">{factText(p)}</p>
                                    <button className="underline" onClick={() => start({ ...p, source: "恢复旧版" }, r.id)}>
                                        恢复此版
                                    </button>
                                </div>
                            ))}
                        </details>
                    )}
                </article>
            ))}
            {more}
            {book.rows.length > 0 && (
                <button
                    className="w-full py-2 text-xs opacity-60"
                    disabled={saving}
                    onClick={() => {
                        if (confirm("确认清空本项目 " + book.rows.length + " 条记忆及全部旧版？不可撤销。原聊天和其他项目不受影响。"))
                            void change({ rows: [] });
                    }}
                >
                    清空本项目记忆
                </button>
            )}
            <CanvasDialog
                title={old ? "修订记忆" : "确认新记忆"}
                open={!!draft}
                onClose={() => {
                    if (!saving) edit(undefined);
                }}
                width={480}
            >
                {draft && (
                    <div className="memory-panel space-y-3 pt-2 text-sm">
                        <label className="block">
                            标题
                            <input
                                className="mt-1 w-full rounded-lg border bg-transparent p-2"
                                placeholder="例如 林夏·服装"
                                aria-label="记忆标题"
                                value={draft.value.title}
                                onChange={(e) => patch({ title: e.target.value })}
                            />
                        </label>
                        <label className="block">
                            分类
                            <select
                                aria-label="记忆分类"
                                className="ml-3 rounded-lg border bg-transparent p-1"
                                value={draft.value.category}
                                onChange={(e) => patch({ category: e.target.value as Fact["category"] })}
                            >
                                {categories.map((c) => (
                                    <option key={c}>{c}</option>
                                ))}
                            </select>
                        </label>
                        <textarea
                            className="block min-h-32 w-full resize-y rounded-lg border bg-transparent p-3 leading-6"
                            aria-label="记忆内容"
                            placeholder="写下已确定的设定、进度或制作要求"
                            value={draft.value.text}
                            onChange={(e) => patch({ text: e.target.value })}
                        />
                        <label className="flex items-center gap-2">
                            <input type="checkbox" checked={draft.value.manual} onChange={(e) => patch({ manual: e.target.checked })} />
                            仅手动勾选，不自动引用
                        </label>
                        <p className="text-xs opacity-70">请勿保存密钥。只在此项目使用，发送前可以取消勾选。</p>
                        <div className="flex justify-end gap-2">
                            <Button variant="ghost" disabled={saving} onClick={() => edit(undefined)}>
                                取消
                            </Button>
                            <Button disabled={saving} onClick={() => void commit()}>
                                <Check />
                                确认保存
                            </Button>
                        </div>
                    </div>
                )}
            </CanvasDialog>
        </section>
    );
}

type Index = ReturnType<typeof useProjectMemory.getState>["index"];
function MemoryPicker({
    index,
    initial,
    query,
    insert,
    apply,
    close,
}: {
    index: Index;
    initial: Memory[];
    query: string;
    insert: boolean;
    apply: (rows: Memory[]) => void;
    close: () => void;
}) {
    const [chosen, choose] = useState(initial);
    const [search, find] = useState("");
    const hits = useMemo(() => index.recommend(query), [index, query]);
    const list = useMemo(
        () => (search ? index.find(search) : [...new Set([...hits.map((h) => h.row), ...initial, ...index.find("")])]),
        [search, index, hits, initial],
    );
    const { visible, more, onScroll } = useVisibleRows(list);
    const reasons = useMemo(() => new Map(hits.map((h) => [h.row, h.reason])), [hits]);
    return (
        <CanvasDialog title={insert ? "带入项目记忆" : "本轮引用"} open onClose={close} width={490}>
            <div className="memory-panel space-y-3 pt-1 text-sm" onWheel={(e) => e.stopPropagation()}>
                <p className="text-xs leading-5 opacity-75">
                    {insert ? "只追加勾选的文字到提示词。请检查后再生成。" : "勾选的资料会随本轮发给所选模型，包括多方评议。只影响本轮。"}
                </p>
                <input
                    className="w-full rounded-lg border bg-transparent px-3 py-2"
                    aria-label="搜索可用记忆"
                    placeholder="搜索此项目的记忆"
                    value={search}
                    onChange={(e) => find(e.target.value)}
                />
                <div onScroll={onScroll} className="max-h-[45dvh] overflow-y-auto">
                    {visible.map((row) => (
                        <label key={row.id} className="flex cursor-pointer items-start gap-3 border-b px-1 py-3 hover:bg-muted">
                            <input
                                type="checkbox"
                                className="mt-1"
                                aria-label={row.title}
                                checked={chosen.includes(row)}
                                onChange={(e) => choose(e.target.checked ? [...chosen, row] : chosen.filter((r) => r !== row))}
                            />
                            <span className="min-w-0 flex-1 break-words">
                                <b className="font-medium">{row.title}</b>
                                <span className="ml-2 text-xs opacity-60">
                                    {reasons.get(row) || row.category} · {row.source}
                                </span>
                                {row.title !== row.text && (
                                    <span className="mt-1 block whitespace-pre-wrap text-xs leading-5">{row.text}</span>
                                )}
                            </span>
                        </label>
                    ))}
                    {more}
                    {!list.length && (
                        <p className="py-5 text-center text-xs opacity-70">
                            {search ? "没有找到相关记忆" : "先在 Agent 的记忆页添加定稿。"}
                        </p>
                    )}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <button className="text-xs underline" onClick={() => choose([])}>
                        取消全选
                    </button>
                    <Button disabled={insert && !chosen.length} onClick={() => apply(chosen)}>
                        {insert ? "带入提示词" : "确认引用"} · {chosen.length}
                    </Button>
                </div>
            </div>
        </CanvasDialog>
    );
}

export function useMemorySelection(
    project: string,
    thread: string,
    prompt: string,
    insert: boolean,
    disabled: boolean,
    fill: (text: string) => void,
) {
    const state = useProjectMemory();
    const { index, book } = state;
    const ready = state.project === project && state.status === "ready";
    const [opened, open] = useState(false);
    const [choice, select] = useState<{ thread: string; rows: Memory[]; base: Book }>();
    const manual = choice?.thread === thread && choice.base === book ? choice.rows : undefined;
    useEffect(() => {
        select(undefined);
        open(false);
    }, [thread, insert, project]);
    const matches = useMemo(
        () =>
            ready && !insert && book.auto && !localCommand(prompt)
                ? index
                      .recommend(prompt)
                      .map((h) => h.row)
                      .filter((r) => !r.manual)
                : [],
        [index, prompt, insert, ready, book],
    );
    const rows = ready && !insert ? (manual ?? matches) : [];
    function reset() {
        select(undefined);
        open(false);
    }
    const bar =
        state.project === project && state.status === "failed" ? (
            <Retry project={project} />
        ) : !ready || !book.rows.length || localCommand(prompt) ? null : (
            <div className="mb-1 flex min-w-0 items-center gap-1 text-xs">
                <button
                    type="button"
                    disabled={disabled || state.saving}
                    className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg px-1 py-1 text-left hover:bg-muted"
                    aria-label={insert ? "带入项目记忆" : "预览本轮记忆"}
                    onClick={() => open(true)}
                >
                    <Bookmark className="size-3.5 shrink-0" />
                    <span className="shrink-0">
                        {insert ? "带入项目记忆" : rows.length ? "将引用 " + rows.length + " 条" : manual ? "本轮不引用" : "选择记忆"}
                    </span>
                    <span className="min-w-0 truncate opacity-70">{rows.map((r) => r.title).join("、")}</span>
                    <ChevronRight className="size-3.5 shrink-0" />
                </button>
                {!insert && (rows.length > 0 || manual) && (
                    <button
                        type="button"
                        disabled={disabled}
                        className="shrink-0 px-1 py-1 underline opacity-70"
                        onClick={() => (rows.length ? select({ thread, rows: [], base: book }) : reset())}
                    >
                        {rows.length ? "本轮不用" : "恢复推荐"}
                    </button>
                )}
                {opened && (
                    <MemoryPicker
                        key={book.revision}
                        index={index}
                        initial={rows}
                        query={prompt}
                        insert={insert}
                        close={() => open(false)}
                        apply={(chosen) => {
                            if (insert) fill(appendFacts(prompt, chosen));
                            else select({ thread, rows: chosen, base: book });
                            open(false);
                        }}
                    />
                )}
            </div>
        );
    const combined = <>{ready && !insert && <Episodes key={thread} project={project} book={book} prompt={prompt} fill={fill} disabled={disabled} />}{bar}</>;
    return { bar: combined, rows, reset };
}

function appendFacts(prompt: string, rows: Memory[]) {
    return [prompt, ...rows.map(factText).filter((line) => !prompt.includes(line))].filter(Boolean).join("\n");
}

export function NodeMemory({ project, prompt, fill }: { project: string; prompt: string; fill: (s: string) => void }) {
    const [opened, open] = useState(false);
    useEffect(() => {
        void loadMemory(project);
    }, [project]);
    const state = useProjectMemory();
    const ready = state.project === project && state.status === "ready";
    if (!ready || !state.book.rows.length) return null;
    return (
        <>
            <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                className="shrink-0 rounded-full"
                title="带入项目记忆"
                aria-label="带入项目记忆"
                onClick={() => open(true)}
            >
                <Bookmark className="size-3.5" />
            </Button>
            {opened && (
                <MemoryPicker
                    key={state.book.revision}
                    index={state.index}
                    initial={[]}
                    query={prompt}
                    insert
                    close={() => open(false)}
                    apply={(chosen) => {
                        fill(appendFacts(prompt, chosen));
                        open(false);
                    }}
                />
            )}
        </>
    );
}
