import { useState } from "react";
import { toast } from "sonner";
import { Link2, Unlink2, AudioLines } from "lucide-react";
import { nanoid } from "nanoid";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import type { CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import { CanvasDialog } from "../canvas-dialog";
import { card, type Book, type Profile } from "./drama";
import { Still } from "./drama-preview";
import { availableMedia, type Media } from "./graph";
import { useLinks, useProjectBook, type Link, type Slot } from "./project-book";
import { ApplyProfiles } from "./apply-profiles";
import "./node-binding.css";

export const bindingTitles = { people: "绑定主体", places: "绑定场景", voice: "绑定音色", use: "引用档案" };
export type BindingAction = keyof typeof bindingTitles;
export function NodeBinding({
    session,
    node,
    action,
    close,
}: {
    session: CanvasSession;
    node: CanvasNodeData;
    action: BindingAction;
    close: () => void;
}) {
    const { book, status, reload, change } = useProjectBook();
    const items = availableMedia(session.getSnapshot().nodes);
    const source = items.find((m) => m.key === node.id);
    return (
        <CanvasDialog open title={bindingTitles[action]} width={470} onClose={close}>
            <div className="node-tools">
                <div className="nt-caption">
                    当前画布 · {node.title} {status.includes("重试") && <button onClick={reload}>{status}</button>}
                </div>
                {book ? (
                    action === "use" ? (
                        <ApplyProfiles session={session} book={book} node={node} items={items} close={close} />
                    ) : source && source.kind === (action === "voice" ? "audio" : "image") ? (
                        <Bind
                            source={source}
                            book={book}
                            action={action}
                            save={(next) => {
                                change(next);
                                close();
                            }}
                        />
                    ) : (
                        <p>素材不可用，请重新选择。</p>
                    )
                ) : (
                    <p role="status">{status}</p>
                )}
            </div>
        </CanvasDialog>
    );
}

function Bind({
    source,
    book,
    action,
    save,
}: {
    source: Media;
    book: Book;
    action: Exclude<BindingAction, "use">;
    save: (b: Book) => void;
}) {
    const actor = action !== "places",
        audio = action === "voice",
        group = actor ? "people" : "places";
    const kind = actor ? "主体" : "场景",
        variant = actor ? "造型" : "机位";
    const list = book[group];
    const bound = useLinks(source.key)?.filter((x) => x.group === group);
    const [id, select] = useState(bound?.[0]?.profile.id ?? "");
    const [name, rename] = useState("");
    const [field, assign] = useState(bound?.[0]?.view ?? bound?.[0]?.slot ?? "picture");
    const [title, titleView] = useState("");
    const existing = list.find((p) => p.id === id);
    const target = audio ? "voice" : existing ? field : "picture";
    const view = existing?.views?.find((x) => x.id === target);
    const slot: Slot = view || target === "new" ? "view" : target === "voice" ? "voice" : target === "sheet" ? "sheet" : "picture";
    const old = slot === "view" ? view?.picture : existing?.[slot];
    const update = (profile: Profile) =>
        save({
            ...book,
            [group]: list.some((p) => p.id === profile.id) ? list.map((p) => (p.id === profile.id ? profile : p)) : [...list, profile],
        });
    function unlink({ profile, slot, view }: Link) {
        update(
            slot === "view"
                ? { ...profile, views: profile.views?.map((x) => (x.id === view ? { ...x, picture: "" } : x)) }
                : { ...profile, [slot]: "" },
        );
        toast.success("已解除绑定，保留档案和原素材");
    }
    function bind() {
        const p = existing ?? card(name.trim());
        if (!p.name.trim()) return toast.error("请先填写" + kind + "名称");
        if (!existing && list.some((x) => x.name.trim() === p.name)) return toast.error("已有同名" + kind + "，请在上方直接选择");
        if (target === "new" && (!title.trim() || p.views?.some((x) => x.name.trim() === title.trim())))
            return toast.error("请填写不重复的" + variant + "名称");
        const picture = source.key;
        const views = p.views ?? [];
        update(
            slot === "view"
                ? {
                      ...p,
                      views: view
                          ? views.map((v) => (v.id === view.id ? { ...v, picture } : v))
                          : [...views, { id: nanoid(), name: title.trim(), detail: "", picture }],
                  }
                : { ...p, [slot]: picture },
        );
        toast.success("已绑定到本画布的" + kind + "「" + p.name + "」");
    }
    return (
        <>
            <div className="nt-source">
                {audio ? <AudioLines /> : <Still m={source} />}
                <div>
                    <strong>{audio ? "专属音色" : actor ? "主体参考" : "场景参考"}</strong>
                    <p className="nt-caption">{audio ? "在本画布的视频节点勾选音色即可引用。" : "可在本画布的图片、视频和分镜中引用。"}</p>
                </div>
            </div>
            {bound?.map((link) => (
                <div className="nt-link" key={link.profile.id + link.slot + link.view}>
                    <span>{link.label}</span>
                    <button onClick={() => unlink(link)}>
                        <Unlink2 size={14} />
                        解除绑定
                    </button>
                </div>
            ))}
            <label>
                选择{kind}
                <select
                    aria-label={"选择" + kind}
                    value={id}
                    onChange={(e) => {
                        select(e.target.value);
                        assign("picture");
                    }}
                >
                    <option value="">＋ 新建{kind}</option>
                    {list.map((p) => (
                        <option key={p.id} value={p.id}>
                            {p.name || "未命名"}
                        </option>
                    ))}
                </select>
            </label>
            {!existing ? (
                <label>
                    {kind}名称
                    <input placeholder={actor ? "例如 林夏" : "例如 车站大厅"} value={name} onChange={(e) => rename(e.target.value)} />
                </label>
            ) : (
                !audio && (
                    <label>
                        绑定位置
                        <select aria-label="绑定位置" value={field} onChange={(e) => assign(e.target.value)}>
                            <option value="picture">{actor ? "主体主图" : "场景主图"}</option>
                            {actor && <option value="sheet">三视图</option>}
                            {existing.views?.map((v) => (
                                <option key={v.id} value={v.id}>
                                    {variant} · {v.name}
                                </option>
                            ))}
                            <option value="new">＋ 新增{variant}</option>
                        </select>
                    </label>
                )
            )}
            {target === "new" && (
                <label>
                    {variant}名称
                    <input value={title} placeholder={actor ? "例如 雨衣" : "例如 正门反打"} onChange={(e) => titleView(e.target.value)} />
                </label>
            )}
            {old && old !== source.key && <p className="nt-caption">此位置已有素材，替换后保留旧节点和已建镜头。</p>}
            <button className="nt-confirm" disabled={old === source.key} onClick={bind}>
                <Link2 size={16} />
                {old === source.key ? "已绑定" : old ? "替换绑定" : existing ? "确认绑定" : "新建并绑定"}
            </button>
        </>
    );
}
