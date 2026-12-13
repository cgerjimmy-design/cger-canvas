import { draftFact, makeIndex } from "../packages/workbench/src/lib/agent/project-memory.ts";
const raw = [
    "顾淮·声音：偏哑而克制",
    "顾淮·服装：深灰大衣",
    "顾淮·发型：利落短发",
    "第13集·陈设：旧桌上有三封没有拆的信",
    "第14集·陈设：旧桌已收走",
    "周瑶·配音：声音明亮",
    "周瑶·造型：耳后别着银扣",
    "制作进度：已经剪到码头戏",
    "画面风格：低反差，冷色温",
    "交付比例：9:16",
    "第13集·顾淮·服装：深色斗篷",
];
const rows = raw.map((s, i) => ({ ...draftFact(s, "手动确认"), past: [], id: i }));
const index = makeIndex(rows);
const queries = [
    ["第13集顾淮的服装", [10]],
    ["顾淮的声音", [0]],
    ["顾淮穿的那件大衣，接着写", [1]],
    ["顾淮换了什么发型", [2]],
    ["第十三集的陈设", [3]],
    ["第十四集桌上是什么", [4]],
    ["给周瑶录台词时用怎样的音色", [5]],
    ["周瑶的造型", [6]],
    ["上次工作做到哪一步", [7]],
    ["画面风格", [8]],
    ["交付画幅", [9]],
    ["查一下项目里的导出比例", [9]],
    ["不用解释，接着做", [7]],
    ["海边这场戏的月亮是什么颜色", []],
    ["第11集顾淮的服装", []],
    ["周瑶和顾淮的声音", [0, 5]],
    ["片子里的侦探是什么打扮", []],
    ["他当时说话是什么感觉", []],
];
let ok = 0;
for (const [q, ids] of queries) {
    const got = index
        .recommend(q)
        .map((i) => i.row.id)
        .sort((a, b) => a - b);
    if (String(got) === String(ids)) ok++;
    else console.log(q, ids, got);
}
console.log({ total: queries.length, ok });

if (ok !== queries.length) throw Error("Unexpected recommendation");
