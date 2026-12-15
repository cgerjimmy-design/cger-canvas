import { changeFolder } from "./originals";
import { useEffect, useState } from "react";
import { Folder, FolderOpen, RefreshCw, ChevronLeft, FolderPlus, FileText, Film, Image as Picture, AudioLines } from "lucide-react";
import { hasHost, post, mime, save, read, type Listing, type Entry } from "./bridge";
import type { Media } from "../shots/graph";
import { content } from "./bridge";
export type Action = (perform: (signal: AbortSignal) => Promise<void>) => void;
export function FolderPane({
    project,
    action,
    notice,
    attach,
    insert,
    selected,
    output,
    folderChanged,
}: {
    project: string;
    action: Action;
    notice: (s: string) => void;
    attach: (s: string) => void;
    insert: (files: File[]) => Promise<void>;
    selected: Media[];
    output: string;
    folderChanged: (root: string) => void;
}) {
    const [listing, list] = useState<Listing>({ entries: [] });
    const [parts, dir] = useState<string[]>([]);
    const [query, search] = useState("");
    const [error, warn] = useState("");
    async function refresh(path = parts) {
        warn("");
        try {
            const result = await post<Listing>(project, "folderList", { parts: path });
            list(result);
            dir(path);
            folderChanged(result.root || "");
            search("");
        } catch {
            list({ entries: [] });
            dir([]);
            folderChanged("");
            warn("请检查访问权限，或重新绑定项目目录。");
        }
    }
    useEffect(() => {
        if (hasHost) void refresh([]);
    }, [project]);
    const open = (entry: Entry, asNode = false) =>
        action(async (signal) => {
            if (entry.folder) return refresh([...parts, entry.name]);
            const file = await read(project, parts, entry, signal);
            if (file.type.startsWith("text/") && !asNode) attach(await file.text());
            else await insert([file]);
        });
    const exportToFolder = (files: ((s: AbortSignal) => Promise<Blob>)[]) =>
        action(async (signal) => {
            const names = [];
            for (const make of files) {
                const blob = await make(signal);
                const auto = blob.type.startsWith("image/")
                    ? "04-生成图片"
                    : blob.type.startsWith("video/")
                      ? "05-生成视频"
                      : blob.type.startsWith("audio/")
                        ? "06-音频"
                        : "01-剧本";
                const dest = parts.length ? parts : [auto];
                const name = await save(project, dest, blob, signal);
                names.push([...dest, name].join("/"));
            }
            notice(names.length === 1 ? "已另存 " + names[0] : "已另存 " + names.length + " 个文件");
            await refresh();
        });
    if (!hasHost) return null;
    const entries = listing.entries.filter((f) => f.name.toLowerCase().includes(query.trim().toLowerCase()));
    return (
        <aside className="cw-dir">
            <div className="cw-line">
                <strong>
                    <FolderOpen /> 项目文件夹
                </strong>
                <button
                    onClick={() =>
                        action(async () => {
                            if (await changeFolder(project)) {
                                await refresh([]);
                                notice("项目文件夹已绑定。已补齐 9 个工作目录及其子目录，原文件保留。");
                            }
                        })
                    }
                >
                    <FolderPlus />
                    {listing.root ? "更换" : "选择文件夹"}
                </button>
            </div>
            <small>绑定后自动补存生成原件。{ /Win/i.test(navigator.platform || navigator.userAgent) ? "建议选择 D 盘等非系统盘，避免占满 C 盘。" : "" }</small>
            {error && <p role="alert">{error}</p>}
            {listing.root ? (
                <>
                    <div className="cw-line">
                        <button
                            className="cw-root"
                            title={listing.root}
                            onClick={() =>
                                action(async () => {
                                    await post(project, "folderReveal", { parts });
                                })
                            }
                        >
                            {[listing.root.replace(/[/\\]+$/, "").split(/[/\\]/).filter(Boolean).at(-1) || listing.root, ...parts].join(" / ")}
                        </button>
                        <button
                            aria-label="上层目录"
                            disabled={!parts.length}
                            onClick={() => action(() => refresh(parts.slice(0, -1)))}
                        >
                            <ChevronLeft />
                        </button>
                        <button aria-label="刷新项目文件" onClick={() => action(() => refresh())}>
                            <RefreshCw />
                        </button>
                    </div>
                    <input
                        type="search"
                        aria-label="搜索当前目录"
                        placeholder="搜索当前目录"
                        value={query}
                        onChange={(e) => search(e.target.value)}
                    />
                    <div className="cw-files">
                        {entries.map((f) => {
                            const kind = mime(f.name).split("/")[0];
                            const Icon = f.folder
                                ? Folder
                                : kind === "image"
                                  ? Picture
                                  : kind === "video"
                                    ? Film
                                    : kind === "audio"
                                      ? AudioLines
                                      : FileText;
                            return (
                                <div className="cw-line" key={f.name}>
                                    <button className="cw-filename" title={f.name} onClick={() => open(f)}>
                                        <Icon />
                                        <span>{f.name}</span>
                                    </button>
                                    {!f.folder && <button onClick={() => open(f, true)}>上画布</button>}
                                </div>
                            );
                        })}
                        {!entries.length && <small>没有匹配的文稿或素材</small>}
                    </div>
                    <button
                        onClick={() =>
                            action(async () => {
                                await post(project, "folderPrepare");
                                await refresh([]);
                                notice("已检查并补齐项目目录，原内容保留。");
                            })
                        }
                    >
                        补齐项目目录
                    </button>
                    <small>
                        点文稿带入任务，点素材导入画布。
                        {parts.length ? "另存到当前目录。" : "在根目录另存时按文稿、图片、视频和音频分类。"}
                    </small>
                    <div className="cw-line">
                        <button
                            disabled={!output.trim()}
                            onClick={() => exportToFolder([async () => new Blob([output], { type: "text/plain" })])}
                        >
                            另存结果
                        </button>
                        <button
                            disabled={!selected.length}
                            onClick={() => exportToFolder(selected.map((m) => (signal) => content(m, signal)))}
                        >
                            保存所选素材 {selected.length}
                        </button>
                        <button
                            onClick={() =>
                                action(async () => {
                                    if (confirm("仅解除此画布和文件夹的关联，目录和文件都将保留。")) {
                                        await changeFolder(project, true);
                                        await refresh([]);
                                    }
                                })
                            }
                        >
                            解绑
                        </button>
                    </div>
                </>
            ) : (
                <p>选择后自动补齐 9 个工作目录。每张画布单独绑定，保留原文件，绑定不会上传内容。{/Win/i.test(navigator.platform || navigator.userAgent) ? "Windows 用户建议选择 D 盘等非系统盘，避免视频占满 C 盘。" : ""}</p>
            )}
        </aside>
    );
}
