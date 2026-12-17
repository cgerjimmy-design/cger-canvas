import { formatConfigReference, parseComposerTokens } from "@infinite-canvas/shared/canvas/config-references";
import { PluginError } from "@infinite-canvas/shared/plugins";

const names = { image: "图片", video: "视频", audio: "音频", text: "文本" } as const;
export type MentionMediaKind = keyof typeof names;

export const mentionLabel = (kind: MentionMediaKind, number: number) =>
    kind === "text" ? "文本" + number : "@" + names[kind] + " " + number;

export const compact = (s: string) => s.replace(/\s/g, "").replace(/＠/g, "@");

// 兼容 @图 1 / @图片01 / @图一..@图九十九 / @视频 1 / @音频 1 / @声音 1 / @语音 1 / @img1 / @video1 / @audio1，
// 同时要求 @ 前不能是英文/数字/下划线且后续不能跟域名后缀，杜绝误伤 foo@img1.com 等邮箱或标识符。
const KIND_PATTERN = "图片|图|视频|音频|声音|语音|image|img|video|audio";
const CN_NUMERAL_PATTERN = "(?:[一二三四五六七八九]十[一二三四五六七八九]?|十[一二三四五六七八九]?|[零〇]?[一二三四五六七八九两])";
const DIGIT_PATTERN = "[0-9０-９]+";
const INDEX_PATTERN = `(?:${DIGIT_PATTERN}|${CN_NUMERAL_PATTERN})`;

export const activeQuery = new RegExp(
    `(?<![A-Za-z0-9_])[@＠]((?:${KIND_PATTERN})[^\\S\\r\\n]*(?:[0-9０-９]*|[零〇一二三四五六七八九十两]*)|[^\\s@＠]*)$`,
    "iu",
);

export function createLooseMentionRegExp() {
    return new RegExp(
        `(?<![A-Za-z0-9_])[@＠](${KIND_PATTERN})[^\\S\\r\\n]*(${INDEX_PATTERN})(?![A-Za-z_])(?!(?:\\.[A-Za-z0-9-]+)*\\.[A-Za-z]{2,})`,
        "giu",
    );
}

function normalizeAsciiDigits(raw: string): string {
    return raw.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
}

const CN_DIGIT_VALUES: Record<string, number> = {
    零: 0,
    〇: 0,
    一: 1,
    二: 2,
    两: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    七: 7,
    八: 8,
    九: 9,
};

export function parseMentionIndex(raw: string): number | null {
    const trimmed = normalizeAsciiDigits(raw.trim());
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
        const value = Number.parseInt(trimmed, 10);
        return Number.isSafeInteger(value) && value >= 1 ? value : null;
    }
    const cleaned = trimmed.replace(/^[零〇]+/, "");
    if (!cleaned) return null;
    if (cleaned === "十") return 10;
    const tenIndex = cleaned.indexOf("十");
    if (tenIndex >= 0) {
        const tensPart = cleaned.slice(0, tenIndex);
        const onesPart = cleaned.slice(tenIndex + 1);
        const tens = tensPart ? CN_DIGIT_VALUES[tensPart] : 1;
        const ones = onesPart ? CN_DIGIT_VALUES[onesPart] : 0;
        if (tens === undefined || tens < 1 || ones === undefined) return null;
        return tens * 10 + ones;
    }
    if (cleaned.length === 1 && CN_DIGIT_VALUES[cleaned] !== undefined && CN_DIGIT_VALUES[cleaned] >= 1) {
        return CN_DIGIT_VALUES[cleaned];
    }
    return null;
}

export function parseMentionAliasKind(rawKind: string): Exclude<MentionMediaKind, "text"> | null {
    const lower = rawKind.trim().toLowerCase();
    if (lower === "图片" || lower === "图" || lower === "image" || lower === "img") return "image";
    if (lower === "视频" || lower === "video") return "video";
    if (lower === "音频" || lower === "声音" || lower === "语音" || lower === "audio") return "audio";
    return null;
}

type BindableReference = {
    label: string;
    nodeId: string;
    kind?: MentionMediaKind;
};

function parseCanonicalSlotKey(ref: BindableReference, fallbackCounts: Record<MentionMediaKind, number>): string | null {
    const cleaned = compact(ref.label);
    const match = /^@(图片|视频|音频)(\d+)$/u.exec(cleaned);
    if (match) {
        const kind = parseMentionAliasKind(match[1]);
        const index = Number.parseInt(match[2], 10);
        if (kind && index >= 1) return `${kind}:${index}`;
    }
    if (ref.kind && ref.kind !== "text") {
        const nextIndex = ++fallbackCounts[ref.kind];
        return `${ref.kind}:${nextIndex}`;
    }
    return null;
}

function buildReferenceLookup(references: readonly BindableReference[]) {
    const bySlot = new Map<string, string>();
    const byCompactLabel = new Map<string, string>();
    const maxIndexByKind: Record<Exclude<MentionMediaKind, "text">, number> = { image: 0, video: 0, audio: 0 };
    const counts: Record<MentionMediaKind, number> = { image: 0, video: 0, audio: 0, text: 0 };

    for (const ref of references) {
        const compactLabel = compact(ref.label);
        if (compactLabel.startsWith("@")) {
            byCompactLabel.set(compactLabel, ref.nodeId);
        }
        const slotKey = parseCanonicalSlotKey(ref, counts);
        if (slotKey) {
            bySlot.set(slotKey, ref.nodeId);
            const [kind, numStr] = slotKey.split(":") as [Exclude<MentionMediaKind, "text">, string];
            const num = Number.parseInt(numStr, 10);
            if (num > maxIndexByKind[kind]) maxIndexByKind[kind] = num;
        }
    }
    return { bySlot, byCompactLabel, maxIndexByKind };
}

export type BindMentionsOptions = {
    /**
     * 实时键入模式下，若末尾正处于阿拉伯数字（如用户准备输入 @图 10 的第 1 位 @图 1），
     * 且当前已连接了 >= 10 的同类型素材，则暂缓转换末尾这一个未完结前缀，直至用户输入空格/标点、失焦、粘贴或回车提交。
     */
    preserveTrailingPartialNumber?: boolean;
};

// Preserve node identity in saved prompts and when a connected group is copied.
export function bindMentions(prompt: string, references: readonly BindableReference[], options?: BindMentionsOptions): string {
    if (!prompt || !references.length) return prompt;
    const { bySlot, byCompactLabel, maxIndexByKind } = buildReferenceLookup(references);
    const tokens = parseComposerTokens(prompt);
    return tokens
        .map((token, tokenIdx) => {
            if (token.type === "reference") return token.value;
            const isLastToken = tokenIdx === tokens.length - 1;
            const pattern = createLooseMentionRegExp();
            return token.value.replace(pattern, (match, rawKind: string, rawIndex: string, offset: number, source: string) => {
                const kind = parseMentionAliasKind(rawKind);
                const index = parseMentionIndex(rawIndex);
                if (!kind || !index) {
                    const direct = byCompactLabel.get(compact(match));
                    return direct ? formatConfigReference(direct) : match;
                }
                const atVeryEnd = isLastToken && offset + match.length === source.length;
                if (
                    options?.preserveTrailingPartialNumber &&
                    atVeryEnd &&
                    /^[0-9０-９]+$/.test(rawIndex) &&
                    maxIndexByKind[kind] >= index * 10
                ) {
                    return match;
                }
                const nodeId = bySlot.get(`${kind}:${index}`) ?? byCompactLabel.get(compact(match));
                return nodeId ? formatConfigReference(nodeId) : match;
            });
        })
        .join("");
}

export function resolveMentions(prompt: string, inputs: readonly { type: MentionMediaKind; nodeId: string }[]) {
    const counts: Record<MentionMediaKind, number> = { image: 0, video: 0, audio: 0, text: 0 };
    const refs = inputs.map((item) => ({
        nodeId: item.nodeId,
        kind: item.type,
        label: mentionLabel(item.type, ++counts[item.type]),
    }));
    const tokens = parseComposerTokens(bindMentions(prompt, refs));
    return tokens
        .map((t) => {
            if (t.type === "text") {
                if (createLooseMentionRegExp().test(t.value)) throw new PluginError("CANVAS_REFERENCE_MISSING");
                return t.value;
            }
            const reference = refs.find((r) => r.nodeId === t.nodeId);
            if (!reference) throw new PluginError("CANVAS_REFERENCE_MISSING");
            return compact(reference.label);
        })
        .join("");
}

export function hasExplicitImageMention(prompt: string): boolean {
    if (!prompt) return false;
    if (/[@＠]\[node:/.test(prompt)) return true;
    const pattern = createLooseMentionRegExp();
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(prompt)) !== null) {
        if (parseMentionAliasKind(match[1]) === "image" && parseMentionIndex(match[2]) !== null) {
            return true;
        }
    }
    return false;
}

export function filterResourceMentionCandidates<
    T extends { kind: MentionMediaKind; label: string; title: string; text?: string },
>(references: readonly T[], rawQuery: string): T[] {
    const trimmed = rawQuery.trim();
    if (!trimmed) return [...references];

    const aliasMatch = new RegExp(`^(${KIND_PATTERN})[^\\S\\r\\n]*(${INDEX_PATTERN})?$`, "iu").exec(trimmed);
    const wantedKind = aliasMatch ? parseMentionAliasKind(aliasMatch[1]) : null;
    const wantedIndex = aliasMatch?.[2] ? parseMentionIndex(aliasMatch[2]) : null;
    const asciiIdx = aliasMatch?.[2] ? normalizeAsciiDigits(aliasMatch[2]) : "";
    const rawDigits = asciiIdx && /^\d+$/.test(asciiIdx) ? String(Number.parseInt(asciiIdx, 10)) : null;

    if (wantedKind) {
        const kindFiltered = references.filter((item) => item.kind === wantedKind);
        if (wantedIndex === null) return kindFiltered;
        const scored: Array<{ item: T; rank: number }> = [];
        kindFiltered.forEach((item, idx) => {
            const slotMatch = /(\d+)$/.exec(compact(item.label));
            const slotNum = slotMatch ? Number.parseInt(slotMatch[1], 10) : idx + 1;
            if (slotNum === wantedIndex) {
                scored.push({ item, rank: 0 });
            } else if (rawDigits && String(slotNum).startsWith(rawDigits)) {
                scored.push({ item, rank: 1 });
            } else if (compact(item.title).toLowerCase().includes(compact(trimmed).toLowerCase())) {
                scored.push({ item, rank: 2 });
            }
        });
        return scored.sort((a, b) => a.rank - b.rank).map((entry) => entry.item);
    }

    const normalizedQuery = compact(trimmed).toLowerCase();
    return references.filter((item) =>
        compact(`${item.label} ${item.title} ${item.kind} ${item.text || ""}`).toLowerCase().includes(normalizedQuery),
    );
}
