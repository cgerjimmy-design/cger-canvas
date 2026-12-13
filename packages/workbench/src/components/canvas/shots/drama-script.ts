import { blank, card, type Book, type Beat, type Profile, validTime } from "./drama";
import { extractRelations } from "./drama-import";
import { parseShots } from "./graph";

export const demo =
    "第1集\n1-1 车站 夜 外\n人物：小夏、林舟\n△ 小夏收拢雨伞，林舟隔着玻璃望向她。\n小夏：你还走吗？\n林舟（低声）：不走了。\n第2集\n2-1 车站 夜 外\n△ 小夏把车票递给林舟。";
const split = /[\s、，,；;]+/;
function getId(list: Profile[], name: string) {
    const match = list.find((c) => c.name.trim() === name);
    if (match) return match.id;
    const profile = card(name);
    list.push(profile);
    return profile.id;
}
function dialogue(line: string) {
    if (/^[△▲◆●*]/.test(line)) return "";
    const name = line.match(/^([^：:，。？！、\s]+?)\s*(?:[（(].*?[）)]\s*)?(?:(?:O\.?S|V\.?O)\.?\s*)?[：:]\s*.+/i)?.[1];
    return !name ||
        /^(画面|运镜|动作|镜头|场景|场次|人物|角色|音效|音乐|字幕|时间|转场|地点|道具|内景|外景|环境|旁白说明|备注|景别|切至|特写|对白)$/.test(
            name,
        )
        ? ""
        : name;
}
export function splitScript(b: Book) {
    if (!validTime(b.seconds)) throw Error("请填写正整数的默认秒数。");
    const people = [...b.people],
        places = [...b.places],
        rows: Beat[] = [];
    let episode = "",
        place = "",
        cast: string[] = [],
        cut = false;
    const lines = b.raw
        .split(/\r\n?|\n/)
        .map((s) => s.trim().replace(/^#+\s*/, ""))
        .filter(Boolean);
    const table = lines.length && lines.every((s) => /[|｜\t]/.test(s));
    const parts = table
        ? parseShots(b.raw, b.seconds).map((s) => {
              if (s.problem) throw Error("第 " + s.line + " 行" + s.problem);
              return { text: s.scene + (s.motion === s.scene ? "" : "\n" + s.motion), seconds: s.seconds };
          })
        : lines.map((text) => ({ text, seconds: b.seconds }));
    for (const { text, seconds } of parts) {
        const ep = text.match(/^(?:【|\[)?(第\s*[零〇一二三四五六七八九十百千万两\d]+\s*集|EP\.?\s*\d+)(?=$|[\s】\]：:·\-])/i);
        if (ep) {
            episode = ep[1];
            place = "";
            cast = [];
            cut = true;
            continue;
        }
        const scene =
            text.match(/^(?:场景|地点|场次)\s*[：:]\s*(.+)$/) ??
            text.match(/^(?:第[零一二三四五六七八九十百\d]+场|\d+\s*[-—.－]\s*\d+)(?:[：:、.．\s]+)(.+)$/) ??
            text.match(/^((?:内景|外景|INT\.|EXT\.)\s*.+)$/i);
        if (scene) {
            const name = scene[1].trim();
            place = getId(places, name);
            const number = text.match(/^(\d+)\s*[-—.－]\s*\d+/)?.[1];
            if (number && (!episode || /^第\d+集$/.test(episode))) episode = "第" + number + "集";
            cast = [];
            cut = true;
            continue;
        }
        if (/^(?:人物)?关系\s*[:：]/.test(text)) {
            for (const claim of text.replace(/^(?:人物)?关系\s*[:：]/, "").split(/[。；;]/)) {
                const m =
                    claim.trim().match(/^(.+?)\s*(?:是|为)\s*(.+?)的(.+)$/) ??
                    claim.trim().match(/^(.+?)\s*(?:和|与|跟|、|及|[-—→]+)\s*(.+?)\s*(?:是|为|[:：])(.+)$/);
                if (m) for (const n of m.slice(1, 3)) if (n.trim()) getId(people, n.trim());
            }
            continue;
        }
        const roster = text.match(/^(?:出场人物|人物|角色|出场)\s*[：:]\s*(.+)$/);
        if (roster) {
            cast = roster[1]
                .replace(/[（(][^）)]*[）)]/g, "")
                .split(split)
                .filter((n) => n && n !== "无")
                .map((n) => getId(people, n));
            continue;
        }
        const name = dialogue(text);
        const speaker = name ? getId(people, name) : "";
        rows.push({ ...blank(seconds), episode, place, text: text.replace(/^[△▲◆●]\s*/, ""), cast, speaker, cut });
        cut = false;
    }
    if (!rows.length) throw Error("没有可拆解的动作或对白。请在场景行下方添加内容。");
    for (const r of rows) {
        const names = people.filter((c) => c.name.trim() && r.text.includes(c.name.trim())).map((c) => c.id);
        r.cast = Array.from(new Set([...r.cast, ...names, ...(r.speaker ? [r.speaker] : [])]));
    }
    return { rows, people, places, relations: extractRelations(lines, people, b.relations) };
}
