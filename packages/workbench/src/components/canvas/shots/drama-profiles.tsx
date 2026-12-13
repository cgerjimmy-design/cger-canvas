import { Still } from "./drama-preview";
import { nanoid } from "nanoid";
import { Plus, X, UserRound, MapPin } from "lucide-react";
import type { Media } from "./graph";
import { card, type RecordShot, type Book, type Profile } from "./drama";
export type Edit = (patch: Partial<Book>) => void;
export function Profiles({ b, edit, media, records }: { b: Book; edit: Edit; media: Media[]; records: RecordShot[] }) {
    function section(group: "people" | "places") {
        const actor = group === "people";
        const name = actor ? "角色" : "场景";
        const list = b[group];
        const add = () => edit({ [group]: [...list, card()] });
        function row(p: Profile, i: number) {
            const update = (patch: Partial<Profile>) => edit({ [group]: list.map((c) => (c === p ? { ...p, ...patch } : c)) });
            function remove() {
                if (!confirm("移除" + (p.name || "此档案") + "？会解除草稿中的绑定，画布上的旧镜头和素材保留。")) return;
                edit({
                    [group]: list.filter((c) => c !== p),
                    relations: b.relations?.filter((x) => x.from !== p.id && x.to !== p.id),
                    rows: b.rows.map((r) => ({
                        ...r,
                        place: r.place === p.id ? "" : r.place,
                        speaker: r.speaker === p.id ? "" : r.speaker,
                        cast: r.cast.filter((id) => id !== p.id),
                    })),
                });
            }
            const views = p.views ?? [],
                what = actor ? "造型" : "机位";
            const episodes = [
                ...new Set(
                    [
                        ...b.rows.filter((s) => (actor ? s.cast.includes(p.id) : s.place === p.id)),
                        ...records.filter((s) => (actor ? s.cast.some((a) => a.id === p.id) : s.place?.id === p.id)),
                    ].map((s) => s.episode || "未分集"),
                ),
            ];
            function select(field: "picture" | "voice" | "sheet", title: string, view?: (typeof views)[number]) {
                const value = view ? view.picture : p[field] || "";
                const put = (v: string) =>
                    view ? update({ views: views.map((a) => (a === view ? { ...a, picture: v } : a)) }) : update({ [field]: v });
                const choices = media.filter((m) => m.kind === (field === "voice" ? "audio" : "image"));
                const current = choices.find((m) => m.key === value);
                return (
                    <label>
                        {current?.kind === "image" && (
                            <span className="dr-mini" aria-hidden>
                                <Still m={current} />
                            </span>
                        )}
                        {title}
                        <select aria-label={name + (i + 1) + title} value={value} onChange={(e) => put(e.target.value)}>
                            <option value="">
                                {choices.length
                                    ? view
                                        ? "沿用主图"
                                        : "暂不绑定"
                                    : field === "voice"
                                      ? "先在画布添加音频"
                                      : "先在画布添加图片"}
                            </option>
                            {value && !choices.some((m) => m.key === value) && <option value={value}>原素材已失效</option>}
                            {choices.map((m) => (
                                <option key={m.key} value={m.key}>
                                    {m.title}
                                </option>
                            ))}
                        </select>
                    </label>
                );
            }
            return (
                <div className="dr-card" key={p.id}>
                    <div className="sb-row">
                        <input
                            className="sb-wide"
                            aria-label={name + (i + 1) + "名称"}
                            placeholder={name + "名称"}
                            value={p.name}
                            onChange={(e) => update({ name: e.target.value })}
                        />
                        <button aria-label={"移除" + name + (i + 1)} onClick={remove}>
                            <X />
                        </button>
                    </div>
                    <textarea
                        aria-label={name + (i + 1) + "设定"}
                        placeholder={actor ? "五官、发型与随身道具" : "空间布局、时段、主光方向与固定物件"}
                        value={p.detail}
                        onChange={(e) => update({ detail: e.target.value })}
                    />
                    <div className="dr-bind">
                        {select("picture", actor ? "定妆图" : "场景图")}
                        {actor && select("voice", "音色")}
                        {actor && select("sheet", "三视图")}
                        {actor &&
                            (["costume", "makeup"] as const).map((k) => (
                                <label key={k}>
                                    {k === "costume" ? "服装" : "妆造"}
                                    <input
                                        aria-label={name + (i + 1) + (k === "costume" ? "服装" : "妆造")}
                                        placeholder={k === "costume" ? "默认服装" : "默认妆造"}
                                        value={p[k] || ""}
                                        onChange={(e) => update({ [k]: e.target.value })}
                                    />
                                </label>
                            ))}
                    </div>
                    <div className="sb-row mt-2">
                        <span className="sb-hint grow">出场 · {episodes.join("、") || "暂未安排"}</span>
                        <button
                            onClick={() =>
                                update({ views: [...views, { id: nanoid(), name: what + (views.length + 1), detail: "", picture: "" }] })
                            }
                        >
                            <Plus />
                            添加{what}
                        </button>
                    </div>
                    {views.map((v, k) => {
                        const set = (a: Partial<typeof v>) => update({ views: views.map((x) => (x === v ? { ...x, ...a } : x)) });
                        const tag = what + (k + 1);
                        return (
                            <div key={v.id} className="dr-variant">
                                <div className="sb-row">
                                    <input
                                        className="sb-wide"
                                        aria-label={tag + "名称"}
                                        value={v.name}
                                        placeholder={what + "名称"}
                                        onChange={(e) => set({ name: e.target.value })}
                                    />
                                    <button
                                        aria-label={"删除" + tag}
                                        onClick={() => {
                                            if (
                                                b.rows.some((s) => s.choices?.[p.id] === v.id) &&
                                                !confirm("相关草稿将恢复默认，已建镜头保留。继续吗？")
                                            )
                                                return;
                                            edit({
                                                [group]: list.map((c) => (c === p ? { ...p, views: views.filter((x) => x !== v) } : c)),
                                                rows: b.rows.map((r) =>
                                                    r.choices?.[p.id] === v.id ? { ...r, choices: { ...r.choices, [p.id]: "" } } : r,
                                                ),
                                            });
                                        }}
                                    >
                                        <X />
                                    </button>
                                </div>
                                <div className="dr-bind">
                                    {select("picture", tag + "参考", v)}
                                    {actor &&
                                        (["costume", "makeup"] as const).map((t) => (
                                            <label key={t}>
                                                {t === "costume" ? "服装" : "妆造"}
                                                <input
                                                    value={v[t] || ""}
                                                    aria-label={tag + (t === "costume" ? "服装" : "妆造")}
                                                    placeholder={t === "costume" ? "服装，空白沿用默认" : "妆造，空白沿用默认"}
                                                    onChange={(e) => set({ [t]: e.target.value })}
                                                />
                                            </label>
                                        ))}
                                    <input
                                        aria-label={tag + "描述"}
                                        value={v.detail}
                                        placeholder={actor ? "补充外观变化" : "拍摄方向、景别、固定物件"}
                                        onChange={(e) => set({ detail: e.target.value })}
                                    />
                                </div>
                            </div>
                        );
                    })}
                </div>
            );
        }
        return (
            <section>
                <div className="sb-row">
                    {actor ? <UserRound size={16} /> : <MapPin size={16} />}
                    <strong>
                        {name}档案 · {list.length}
                    </strong>
                    <div className="grow" />
                    <button onClick={add}>
                        <Plus />
                        添加{name}
                    </button>
                </div>
                {list.length ? list.map(row) : <p className="sb-hint">可先拆解剧本，自动建立{actor ? "说话人" : "场景"}档案。</p>}
            </section>
        );
    }
    return (
        <div>
            <div className="sb-row">
                <strong>全局风格</strong>
                <span className="sb-hint">只用于新建分镜。改动后可到连戏检查核对旧镜头。</span>
            </div>
            <textarea
                aria-label="全局风格"
                placeholder="填写全剧统一的画风、色调、镜头质感和需要保持的细节"
                value={b.style}
                onChange={(e) => edit({ style: e.target.value })}
            />
            <p className="sb-hint">请先将参考图和有权使用的人声音频放上画布。说话人的音色只连接到对应视频，效果取决于所选模型。</p>
            <div className="dr-grid">
                {section("people")}
                {section("places")}
            </div>
        </div>
    );
}
