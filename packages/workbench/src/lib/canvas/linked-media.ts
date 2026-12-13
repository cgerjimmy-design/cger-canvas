import { formatConfigReference, parseComposerTokens } from "@infinite-canvas/shared/canvas/config-references";
import { PluginError } from "@infinite-canvas/shared/plugins";

const names = { image: "图片", video: "视频", audio: "音频", text: "文本" } as const;
type Kind = keyof typeof names;
export const mentionLabel = (kind: Kind, number: number) => (kind === "text" ? "文本" + number : "@" + names[kind] + " " + number);
export const activeQuery = /[@＠]((?:图片|视频|音频)[^\S\r\n]*\d*|[^\s@＠]*)$/u;
const numbered = /[@＠](图片|视频|音频)[^\S\r\n]*(\d+)/gu;
export const compact = (s: string) => s.replace(/\s/g, "").replace(/＠/g, "@");

// Preserve node identity in saved prompts and when a connected group is copied.
export function bindMentions(prompt: string, references: readonly { label: string; nodeId: string }[]) {
    const ids = new Map(references.map((r) => [compact(r.label), r.nodeId]));
    return parseComposerTokens(prompt)
        .map((t) =>
            t.type === "reference"
                ? t.value
                : t.value.replace(numbered, (match) => {
                      const id = ids.get(compact(match));
                      return id ? formatConfigReference(id) : match;
                  }),
        )
        .join("");
}

export function resolveMentions(prompt: string, inputs: readonly { type: Kind; nodeId: string }[]) {
    const counts = { image: 0, video: 0, audio: 0, text: 0 };
    const refs = inputs.map((item) => ({ nodeId: item.nodeId, label: mentionLabel(item.type, ++counts[item.type]) }));
    const tokens = parseComposerTokens(bindMentions(prompt, refs));
    return tokens
        .map((t) => {
            if (t.type === "text") {
                if (t.value.match(numbered)) throw new PluginError("CANVAS_REFERENCE_MISSING");
                return t.value;
            }
            const reference = refs.find((r) => r.nodeId === t.nodeId);
            if (!reference) throw new PluginError("CANVAS_REFERENCE_MISSING");
            return compact(reference.label);
        })
        .join("");
}
