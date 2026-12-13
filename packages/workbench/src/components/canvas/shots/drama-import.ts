import { unzipSync } from "fflate";
import type { Book } from "./drama";
export async function readScript(file: File) {
    if (/\.docx$/i.test(file.name)) {
        const xml = unzipSync(new Uint8Array(await file.arrayBuffer()), { filter: (e) => e.name === "word/document.xml" })[
            "word/document.xml"
        ];
        if (!xml) throw Error("找不到 Word 正文。请另存为 DOCX 或纯文本。");
        const doc = new DOMParser().parseFromString(new TextDecoder().decode(xml), "application/xml");
        if (doc.querySelector("parsererror")) throw Error("无法读取 Word 正文。请重新导出。");
        return Array.from(doc.getElementsByTagNameNS("*", "p"), (p) =>
            Array.from(p.getElementsByTagNameNS("*", "t"), (t) => t.textContent).join(""),
        ).join("\n");
    }
    if (!/\.(txt|md|tsv|fountain)$/i.test(file.name)) throw Error("请选择 DOCX、TXT、MD、Fountain 或 TSV 文件。");
    const data = await file.arrayBuffer();
    try {
        return new TextDecoder("utf-8", { fatal: true }).decode(data);
    } catch {
        return new TextDecoder("gb18030", { fatal: true }).decode(data);
    }
}
export function extractRelations(lines: string[], people: Book["people"], prior: Book["relations"] = []) {
    const pairs = prior.filter((r) => r.confirmed || !r.source || lines.includes(r.source)),
        names = people.filter((c) => c.name.trim()).sort((a, b) => b.name.length - a.name.length);
    for (const line of lines) {
        const explicit = /^(?:人物)?关系\s*[:：]/.test(line);
        for (const part of line.replace(/^(?:人物)?关系\s*[:：]/, "").split(/[。！？;；]/)) {
            const hits = names
                .map((c) => ({ c, pos: part.indexOf(c.name) }))
                .filter((h) => h.pos >= 0)
                .sort((a, b) => a.pos - b.pos);
            for (let i = 1; i < hits.length; i++) {
                const { c: a, pos: x } = hits[i - 1],
                    { c: b, pos: y } = hits[i];
                if (y < x + a.name.length) continue;
                const middle = part.slice(x + a.name.length, y).trim(),
                    after = part.slice(y + b.name.length).trim();
                // Record a claim with its source. Only confirmed claims enter the shot prompt.
                let label = "";
                if (/^(是|为|原来是|就是|曾是)$/.test(middle) && after.startsWith("的")) label = after.slice(1);
                else if (/^(和|与|跟|、|及|[-—→]+)$/.test(middle) && (explicit || /^(是|为|曾是|系)/.test(after)))
                    label = after.replace(/^(?:是|为|系|曾是|[:：])\s*/, "");
                else if (explicit && /^的.+是$/.test(middle)) label = middle.slice(1, -1);
                else continue;
                label = label.split(/[，,：:、]/)[0].trim();
                if (!label) continue;
                const [from, to] = middle.startsWith("的") ? [b.id, a.id] : [a.id, b.id];
                if (!pairs.some((p) => p.from === from && p.to === to && p.label === label))
                    pairs.push({ from, to, label, confirmed: false, source: line });
            }
        }
    }
    return pairs;
}
