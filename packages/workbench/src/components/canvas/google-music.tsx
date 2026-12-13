import { useEffect, useState, type RefObject } from "react";
import { ArrowUpRight, Copy, Music2, Upload } from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { parseComposerTokens } from "@infinite-canvas/shared/canvas/config-references";
import type { CanvasNodeMetadata } from "@infinite-canvas/shared/canvas/schema/canvas";
import type { CanvasNodeContext } from "@infinite-canvas/plugin-sdk";
import { canvasImportMedia } from "@infinite-canvas/plugin-sdk/builtin";
import { getPluginErrorMessage } from "@infinite-canvas/shared/plugins";
import { hostActions } from "@workbench/lib/canvas/host-actions";
import { registerChangedCanvasAssets } from "@workbench/lib/canvas/register-canvas-asset";
import type { CanvasResourceReference } from "@workbench/lib/canvas/canvas-resource-references";
import { hasHost } from "./work/bridge";
import { CanvasSegments } from "./canvas-segments";

type Preferences = NonNullable<CanvasNodeMetadata["googleMusic"]>;
type Props = {
    ctx: CanvasNodeContext;
    settings: Preferences;
    prompt: string;
    references: CanvasResourceReference[];
    link: RefObject<HTMLAnchorElement | null>;
    change: (value: Preferences) => void;
    fill: (text: string) => void;
};

const musicURL = "https://gemini.google.com/music";
function describe(prompt: string, refs: CanvasResourceReference[], settings: Preferences) {
    const used = new Set<string>();
    let missing = false;
    const body = parseComposerTokens(prompt)
        .map((token) => {
            if (token.type === "text") return token.value;
            const ref = refs.find((r) => r.nodeId === token.nodeId);
            if (!ref?.text?.trim()) missing = true;
            used.add(token.nodeId);
            return ref?.text?.trim() || "";
        })
        .join("")
        .trim();
    const other = refs
        .filter((r) => !used.has(r.nodeId))
        .map((r) => r.text?.trim())
        .filter((value) => value && value !== body);
    if (missing || (!body && !other.length)) return { text: "", missing };
    const voice =
        settings.voice === "instrumental"
            ? "纯器乐，不加人声、吟唱或旁白。"
            : settings.voice === "vocal"
              ? "创作有人声演唱的歌曲。若提供歌词，保留歌词原文。"
              : "";
    const length = settings.length === "short" ? "时长约一分钟。" : settings.length === "full" ? "完整曲目，约两到三分钟。" : "";
    return { text: ["请用 Lyria 直接生成可播放的音乐。" + voice + length, body, ...other].filter(Boolean).join("\n\n"), missing };
}

export function GoogleMusic({ ctx, settings, prompt, references, link, change, fill }: Props) {
    const [notice, tell] = useState("");
    const [manual, preview] = useState(false);
    const [busy, working] = useState(false);
    const { text, missing } = describe(prompt, references, settings);
    const hasAudio = Boolean(ctx.node.metadata?.storageKey || ctx.node.metadata?.content);
    useEffect(() => {
        tell("");
        preview(false);
    }, [ctx.node.metadata?.storageKey]);
    useEffect(() => tell(""), [text]);
    async function copy() {
        try {
            await navigator.clipboard.writeText(text);
            tell("提示词已复制，在 Gemini 粘贴并发送。");
        } catch {
            preview(true);
            tell("浏览器未允许复制。请选中下方提示词复制。");
        }
    }
    async function receive(files: File[]) {
        if (!files.length || busy) return;
        working(true);
        tell("正在本机读取音乐…");
        const before = ctx.getNodes();
        try {
            const snapshot = await ctx.commands.execute(
                canvasImportMedia,
                {
                    nodeId: ctx.node.id,
                    files,
                    position: { ...ctx.node.position },
                },
                { scope: ctx.scope },
            );
            if (ctx.scope.signal.aborted) return;
            registerChangedCanvasAssets(before, snapshot.nodes);
            tell("");
        } catch (e) {
            if (!ctx.scope.signal.aborted) tell(getPluginErrorMessage(e));
        } finally {
            working(false);
        }
    }
    return (
        <div
            data-google-music=""
            className="mt-2 space-y-2 border-t border-current/10 pt-3 text-xs leading-5"
            style={{ contain: "inline-size" }}
            onDragOver={(event) => {
                event.preventDefault();
                event.stopPropagation();
            }}
            onDrop={(event) => {
                event.preventDefault();
                event.stopPropagation();
                void receive(Array.from(event.dataTransfer.files));
            }}
        >
            <div className="flex flex-wrap items-center justify-between gap-1.5">
                <CanvasSegments
                    compact
                    label="演唱方式"
                    value={settings.voice || "auto"}
                    onChange={(voice) => change({ ...settings, voice })}
                    options={[
                        { value: "auto", label: "按描述" },
                        { value: "instrumental", label: "纯音乐" },
                        { value: "vocal", label: "有人声" },
                    ]}
                />
                <CanvasSegments
                    compact
                    label="曲目长度"
                    value={settings.length || "auto"}
                    onChange={(length) => change({ ...settings, length })}
                    options={[
                        { value: "auto", label: "自动" },
                        { value: "short", label: "短曲" },
                        { value: "full", label: "完整曲目" },
                    ]}
                />
            </div>
            <div className="opacity-80">
                请用与反重力相同的 Google 账号。额度以 Gemini 为准，不扣 CGER 余额。
                {settings.length === "full" && "完整曲目请在 Gemini 切到 Pro。"}
            </div>
            <div className="flex flex-wrap items-center gap-2">
                <a
                    href={text ? musicURL : undefined}
                    target={hasHost ? "_self" : "_blank"}
                    rel="noopener noreferrer"
                    ref={link}
                    aria-disabled={!text}
                    className="inline-flex h-9 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl bg-foreground px-3 font-medium text-background aria-disabled:opacity-50"
                    onClick={(event) => {
                        if (!text) {
                            event.preventDefault();
                            return;
                        }
                        void copy();
                        change({ ...settings, waiting: true });
                    }}
                >
                    <Music2 className="size-4" />
                    复制并打开 Google 音乐
                    <ArrowUpRight className="size-3.5" />
                </a>
                <Button
                    size="sm"
                    variant="outline"
                    className="h-9 rounded-xl text-xs"
                    disabled={busy}
                    type="button"
                    onClick={() =>
                        void hostActions.canvasOpenMediaPicker({ nodeId: ctx.node.id }).catch((e) => tell(getPluginErrorMessage(e)))
                    }
                >
                    <Upload className="size-3.5" />
                    {hasAudio ? "替换音乐" : "导入音乐"}
                </Button>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-x-2">
                {missing ? (
                    <span role="alert">引用文本已断开，请用 @ 重新选择。</span>
                ) : text ? (
                    <button type="button" className="underline underline-offset-2" onClick={() => preview(!manual)}>
                        {manual ? "收起提示词" : "预览提示词"}
                        {references.length ? " · 含连线文本" : ""}
                    </button>
                ) : (
                    <button
                        type="button"
                        className="underline underline-offset-2"
                        onClick={() =>
                            fill("悬疑短剧配乐，低音提琴和稀疏钢琴，开头压低，给对白留空间，真相揭晓前突然停顿，结尾留一个未解决的和弦。")
                        }
                    >
                        试填一段配乐示例
                    </button>
                )}
                {text && (
                    <button type="button" className="inline-flex items-center gap-1" onClick={() => void copy()}>
                        <Copy className="size-3" />
                        仅复制
                    </button>
                )}
            </div>
            {manual && text && (
                <textarea
                    aria-label="音乐提示词预览"
                    value={text}
                    readOnly
                    onFocus={(e) => e.currentTarget.select()}
                    className="h-24 w-full resize-y rounded-lg bg-muted p-2"
                />
            )}
            <div className="rounded-lg bg-muted/70 px-2.5 py-1.5" role="status">
                {notice ||
                    (hasAudio && !settings.waiting ? "已导入本节点，可直接试听或加入剪辑。" : "在 Gemini 选「制作音乐」，粘贴并发送。")}
                <div className="opacity-75">下载「仅音频」后拖到这里。带封面的 MP4 也能在本机提取音轨。</div>
            </div>
        </div>
    );
}
