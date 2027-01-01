import { useMemo, useState } from "react";
import { categories, displayBucket, groupVideoLines, lineLabel, type CatalogLabel } from "@workbench/lib/cger-catalog";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";

// Tags are display metadata. Never rewrite a route ID or infer billing from its name.
const series: [RegExp, string][] = [
    [/seedance|即梦视频/, "Seedance"],
    [/happywan/, "HappyWan"],
    [/minimax-?h(?=\d)|海螺-?h(?=\d)/, "MiniMax H"],
    [/kling|可灵/, "Kling"],
    [/(?:^|-)wan|万相/, "Wan"],
    [/magi(?=$|[0-9-])/, "MAGI"],
    [/veo/, "Veo"],
    [/sora/, "Sora"],
    [/vidu/, "Vidu"],
    [/runway/, "Runway"],
    [/hailuo|海螺/, "海螺"],
    [/nano-?banana/, "Nano Banana"],
    [/gpt-?image|^dg-image(?=-2\.5-flare)/, "GPT Image"],
    [/seedream/, "Seedream"],
    [/imagen/, "Imagen"],
    [/flux/, "FLUX"],
    [/midjourney/, "Midjourney"],
    [/gemini-omni/, "Gemini Omni"],
];
const brands: [RegExp, string][] = [
    [/claude/, "Claude"], [/deepseek/, "DeepSeek"], [/grok/, "Grok"], [/gemini/, "Gemini"],
    [/gpt/, "GPT"], [/qwen|千问/, "Qwen"], [/glm/, "GLM"], [/doubao|豆包/, "豆包"],
    [/minimax/, "MiniMax"], [/lyria/, "Lyria"], [/suno/, "Suno"], [/elevenlabs/, "ElevenLabs"],
];

function modelFamily(name: string) {
    const key = name.toLowerCase().replace(/[\s_/]+/g, "-");
    for (const [pattern, label] of series) {
        const match = pattern.exec(key);
        if (!match) continue;
        const tail = key.slice(match.index + match[0].length);
        const version = /^-?v?(\d+)(?:\.(\d+)|-(\d)(?!\d|[kp]\b))?(?!\d|[kp]\b)/.exec(tail);
        if (!version || label === "HappyWan" || version[1].startsWith("0")) return label;
        const [, major, minor, hyphenMinor] = version;
        const decimal = minor ?? hyphenMinor ?? (["Seedance", "Wan", "Kling"].includes(label) ? "0" : "");
        return label + (label === "MiniMax H" ? "" : " ") + major + (decimal ? "." + decimal : "");
    }
    return brands.find(([pattern]) => pattern.test(key))?.[1] ?? "其他";
}

type Entry = { name: string; catalog?: CatalogLabel; provider?: string; groupId?: string };
const priority = (name: string) => name === "Seedance 2.5" ? 0 : name === "Seedance 2.0" ? 1 : name === "其他" ? 3 : 2;

export function useModelFamilies<T extends Entry>(models: T[], search: string) {
    const [filter, setFamily] = useState("");
    const { rows, tags } = useMemo(() => {
        const counts = new Map<string, number>();
        const rows = models.map(model => {
            const family = modelFamily(model.name);
            counts.set(family, (counts.get(family) ?? 0) + 1);
            const bucket = model.catalog?.bucket ?? 5;
            const keywords = [model.name, family, family.replaceAll(" ", ""), model.provider, model.catalog?.line ? lineLabel(model.catalog.line) : "", categories[bucket]].join(" ").toLowerCase();
            return { model, family, bucket, keywords };
        });
        rows.sort((a, b) => a.bucket - b.bucket || (a.model.catalog?.price ?? 0) - (b.model.catalog?.price ?? 0));
        const tags = [...counts].sort(([a, x], [b, y]) => priority(a) - priority(b) || y - x || b.localeCompare(a, "en", { numeric: true }));
        tags.unshift(["", models.length]);
        return { rows: groupVideoLines(rows, row => row.model.catalog, row => row.model.groupId ?? ""), tags };
    }, [models]);
    const family = tags.some(([name]) => name === filter) ? filter : "";
    const words = search.toLowerCase().trim().split(/\s+/);
    const visible = rows.filter(row => (!family || row.family === family) && words.every(word => row.keywords.includes(word))).map(row => row.model);
    const counts = new Map<number, number>();
    for (const { catalog } of visible) {
        const bucket = displayBucket(catalog);
        counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
    }
    return { visible, counts, tags, family, setFamily };
}

export function ModelFamilyTabs({ tags, family, onChange }: { tags: [string, number][]; family: string; onChange: (family: string) => void }) {
    if (tags.length < 2 || (tags.length === 2 && tags[1][0] === "其他")) return null;
    return (
        <div role="group" aria-label="模型系列" className="thin-scrollbar flex max-h-24 min-w-0 shrink-0 flex-wrap gap-1 overflow-y-auto overscroll-contain">
            {tags.map(([name, count]) => (
                <button key={name} type="button" aria-label={name || "全部"} aria-pressed={family === name}
                    className={cn("inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                        family === name ? "bg-primary font-medium text-primary-foreground" : "text-muted-foreground hover:bg-accent hover:text-accent-foreground")}
                    onClick={() => onChange(name)}>
                    {name || "全部"}<span aria-hidden className="rounded bg-current/5 px-1 text-[11px] tabular-nums opacity-80">{count}</span>
                </button>
            ))}
        </div>
    );
}
