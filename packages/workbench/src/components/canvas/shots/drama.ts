import { canvasGraphSchema } from "@infinite-canvas/shared/canvas/schema/canvas";
import { nanoid } from "nanoid";
import { z } from "zod";
import { formatConfigReference as token } from "@infinite-canvas/shared/canvas/config-references";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import type { Media, Shot } from "./graph";

const look = z.object({
    id: z.string(),
    name: z.string(),
    picture: z.string(),
    detail: z.string(),
    costume: z.string().optional(),
    makeup: z.string().optional(),
});
const profile = look.extend({ voice: z.string(), views: z.array(look).optional(), sheet: z.string().optional() });
const beat = z.object({
    id: z.string(),
    episode: z.string(),
    place: z.string(),
    cast: z.array(z.string()),
    speaker: z.string(),
    text: z.string(),
    seconds: z.string(),
    cut: z.boolean(),
    still: z.string().optional(),
    clip: z.string().optional(),
    choices: z.record(z.string(), z.string()).optional(),
});
const rules = z.object({ style: z.string(), ratio: z.enum(["9:16", "16:9", "1:1"]), seconds: z.string(), join: z.boolean() });
export const bookSchema = rules.extend({
    people: z.array(profile),
    places: z.array(profile),
    raw: z.string(),
    rows: z.array(beat),
    relations: z
        .array(z.object({ from: z.string(), to: z.string(), label: z.string(), source: z.string(), confirmed: z.boolean() }))
        .optional(),
    kits: z.array(canvasGraphSchema.extend({ name: z.string() })).optional(),
    presets: z.array(rules.extend({ name: z.string() })),
});
export type Book = z.infer<typeof bookSchema>;
export type Beat = z.infer<typeof beat>;
export type Profile = z.infer<typeof profile>;
export const fresh = (): Book => ({
    people: [],
    places: [],
    style: "",
    ratio: "9:16",
    seconds: "6",
    join: true,
    rows: [],
    raw: "",
    presets: [],
});
export const card = (name = ""): Profile => ({ id: nanoid(), name, detail: "", picture: "", voice: "" });
export const blank = (seconds: string): Beat => ({
    id: nanoid(),
    episode: "",
    place: "",
    cast: [],
    speaker: "",
    text: "",
    seconds,
    cut: false,
});
export function validTime(s: string) {
    return /^\d+$/.test(s) && Number.isSafeInteger(+s) && +s > 0;
}
export function linked(b: Book, i: number) {
    const r = b.rows[i],
        prev = b.rows[i - 1];
    return !!(b.join && r && !r.cut && r.place && prev && prev.episode === r.episode && prev.place === r.place);
}
type Graph = ReturnType<CanvasSession["getSnapshot"]>;
const pin = z.object({
    id: z.string(),
    name: z.string(),
    detail: z.string(),
    picture: z.string(),
    voice: z.string(),
    view: z.string().optional(),
    sheet: z.string().optional(),
    sheetKey: z.string().optional(),
    pictureKey: z.string(),
    voiceKey: z.string(),
});
export const recordSchema = z.object({
    row: z.string(),
    episode: z.string(),
    style: z.string(),
    ratio: z.string(),
    cast: z.array(pin),
    place: pin.optional(),
    speaker: z.string(),
    previous: z.string(),
    image: z.string(),
    text: z.string(),
    tail: z.string().optional(),
    tailSource: z.string().optional(),
    tailSourceKey: z.string().optional(),
    scene: z.string(),
    direction: z.string(),
    motion: z.string(),
    seconds: z.string(),
});
export type RecordShot = z.infer<typeof recordSchema>;
export type Direction = {
    refs: Media[];
    direction: string;
    join: boolean;
    record: Omit<RecordShot, "previous" | "image" | "text" | "direction" | "motion">;
};
export function indexShots(nodes: Graph["nodes"]) {
    return nodes.flatMap((node) => {
        if (node.type !== "video" || !node.metadata?.drama) return [];
        const found = recordSchema.safeParse(node.metadata.drama);
        return found.success ? [{ node, record: found.data }] : [];
    });
}
// Track resource changes without storing signed URLs or duplicating embedded images in metadata.
export function identity(m?: Media) {
    if (!m) return "";
    if (m.storageKey) return m.storageKey;
    let value = 2166136261;
    const url = m.url ?? "";
    for (let i = 0; i < url.length; i++) value = Math.imul(value ^ url.charCodeAt(i), 16777619);
    return "url-" + (value >>> 0);
}
export function appearance(c: Profile, view?: string) {
    const v = view ? c.views?.find((a) => a.id === view) : undefined;
    const costume = v?.costume || c.costume,
        makeup = v?.makeup || c.makeup;
    const detail = [c.detail, v?.name, v?.detail, costume && "服装 " + costume, makeup && "妆造 " + makeup].filter(Boolean).join(" · ");
    return { detail, picture: v?.picture || c.picture, missing: !!view && !v };
}
export function plan(b: Book, media: Media[]) {
    const available = new Map(media.map((m) => [m.key, m]));
    const profiles = new Map([...b.people, ...b.places].map((c) => [c.id, c]));
    const errors = new Set<string>(),
        notes = new Set<string>();
    for (const group of [b.people, b.places]) {
        const seen = new Set<string>();
        for (const c of group) {
            if (!c.name.trim()) errors.add("请填写空白档案的名称，或移除空白档案。");
            if (seen.has(c.name.trim())) errors.add(c.name + " 的名称重复，请区分不同造型或场次。");
            seen.add(c.name.trim());
        }
    }
    const shots = b.rows.map((r, i): Shot => {
        const heading = (r.episode || "未分集") + " · 第 " + (i + 1) + " 镜";
        const refs = new Map<string, Media>();
        const look: string[] = [],
            voices: string[] = [];
        const bind = (c: Profile, id: string, kind: "audio" | "image") => {
            const m = available.get(id);
            if (id && m?.kind !== kind)
                errors.add(c.name + " 的" + (kind === "audio" ? "音色" : "参考图") + "已失效，请重新绑定或取消引用。");
            else if (id && m) refs.set(id, m);
            return identity(m);
        };
        function snapshot(id: string, isPlace: boolean) {
            const c = profiles.get(id);
            if (!c) {
                errors.add(heading + " 缺少档案，请重新选择。");
                return [];
            }
            const name = c.name.trim();
            const voice = id === r.speaker ? c.voice : "";
            const view = r.choices?.[id];
            const { picture, detail, missing } = appearance(c, view);
            const sheet = isPlace ? "" : c.sheet || "";
            if (missing) errors.add(heading + " 的" + name + "选项已失效，请重新选择。");
            if (!isPlace && !picture && !sheet && !detail.trim()) notes.add(name + " 尚无定妆图或外观描述。");
            if (id === r.speaker && !voice) notes.add(name + " 有台词，尚未绑定音色。");
            look.push(
                [isPlace ? "场景" : "人物", name, detail.trim(), picture && token(picture), sheet && "三视图 " + token(sheet)]
                    .filter(Boolean)
                    .join(" · "),
            );
            if (voice) voices.push(name + " 的音色参考 " + token(voice));
            return [
                {
                    id,
                    name,
                    detail,
                    view,
                    picture,
                    voice,
                    pictureKey: bind(c, picture, "image"),
                    sheet,
                    sheetKey: bind(c, sheet, "image"),
                    voiceKey: bind(c, voice, "audio"),
                },
            ];
        }
        if (!r.text.trim() || !validTime(r.seconds)) errors.add(heading + " 需要画面内容和正整数秒数。");
        if (!r.place) notes.add(heading + " 未选场景，不会自动接镜。");
        for (const pair of b.relations ?? []) {
            if (!pair.confirmed || !r.cast.includes(pair.from) || !r.cast.includes(pair.to) || !pair.label.trim()) continue;
            const a = profiles.get(pair.from),
                z = profiles.get(pair.to);
            if (a && z) look.push("关系 · " + a.name + " → " + z.name + " · " + pair.label);
        }
        if (r.speaker && !r.cast.includes(r.speaker)) errors.add(heading + " 的说话人未在出场名单中。");
        const place = r.place ? snapshot(r.place, true)[0] : undefined;
        const cast = r.cast.flatMap((id) => snapshot(id, false));
        if (r.speaker && r.text.replace(/^.*?[：:]/, "").replace(/\s/g, "").length > Number(r.seconds) * 5)
            notes.add(heading + " 的台词按每秒 5 字粗估偏长，建议延长或拆镜。");
        const style = b.style.trim() ? "全剧风格 · " + b.style.trim() : "";
        const scene = r.text.trim();
        const direction = [style, ...look].filter(Boolean).join("\n");
        const motion = [scene, style, ...voices].filter(Boolean).join("\n");
        return {
            scene,
            motion,
            seconds: r.seconds,
            line: i + 1,
            drama: {
                refs: [...refs.values()],
                direction,
                join: linked(b, i),
                record: {
                    row: r.id,
                    episode: r.episode,
                    style: b.style,
                    ratio: b.ratio,
                    place,
                    cast,
                    speaker: r.speaker,
                    scene,
                    seconds: r.seconds,
                },
            },
        };
    });
    return { shots, errors: [...errors], notes: [...notes] };
}
export function audit(b: Book, graph: Graph, media: Media[]) {
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    const cards = new Map([...b.people, ...b.places].map((p) => [p.id, p]));
    const available = new Map(media.map((m) => [m.key, m]));
    const wires = new Set(graph.connections.map((c) => c.fromNodeId + ":" + c.toNodeId));
    return indexShots(graph.nodes).map(({ node, record: r }) => {
        const warnings = new Set<string>();
        const check = (id: string, target: string, label: string) => {
            if (id && !wires.has(id + ":" + target)) warnings.add(label + "连线缺失");
        };
        const image = byId.get(r.image),
            text = byId.get(r.text);
        if (r.style !== b.style || r.ratio !== b.ratio) warnings.add("全剧风格或画幅有变");
        if (!r.place) warnings.add("未选场景");
        if (!image || !text) warnings.add("分镜图或文字节点已移除");
        if (image && (image.metadata?.composerContent ?? "") !== r.direction) warnings.add("画面提示词已编辑");
        if (text && text.metadata?.content !== r.scene) warnings.add("文字已编辑");
        if (node.metadata?.composerContent !== r.motion) warnings.add("视频提示词已编辑");
        if (node.metadata?.seconds !== r.seconds) warnings.add("时长已改");
        if (image?.metadata?.size !== r.ratio || node.metadata?.size !== videoSize(r.ratio)) warnings.add("节点画幅已改");
        check(r.image, node.id, "分镜图");
        check(r.text, r.image, "文字");
        check(r.previous, r.image, "接镜");
        if (r.tail) {
            check(r.tail, node.id, "尾帧");
            if (!available.has(r.tail)) warnings.add("尾帧不可用");
            if (r.tailSource && identity(available.get(r.tailSource)) !== r.tailSourceKey) warnings.add("前镜已变化，请重新核对尾帧");
        }
        for (const c of [...r.cast, ...(r.place ? [r.place] : [])]) {
            const now = cards.get(c.id);
            if (!now) warnings.add(c.name + " 档案已移除");
            else {
                const current = appearance(now, c.view);
                if (current.missing) warnings.add(c.name + " 造型或机位已移除");
                if (now.name.trim() !== c.name || current.detail !== c.detail) warnings.add(c.name + " 设定有变");
                if (current.picture !== c.picture || (now.sheet || "") !== (c.sheet || "")) warnings.add(c.name + " 参考图已改绑");
                if (c.id === r.speaker && now.voice !== c.voice) warnings.add(c.name + " 音色已改绑");
            }
            if (c.id === r.speaker && !c.voice) warnings.add(c.name + " 未绑定音色");
            for (const [id, key, target, label] of [
                [c.picture, c.pictureKey, r.image, "参考图"],
                [c.sheet, c.sheetKey, r.image, "三视图"],
                [c.voice, c.voiceKey, node.id, "音色"],
            ] as const) {
                if (!id) continue;
                if (!available.has(id) || identity(available.get(id)) !== key) warnings.add(c.name + " " + label + "已变化或不可用");
                check(id, target, c.name + " " + label);
            }
        }
        return { node, record: r, warnings: [...warnings] };
    });
}
export const videoSize = (ratio: string) => (ratio === "9:16" ? "720x1280" : ratio === "16:9" ? "1280x720" : "720x720");
