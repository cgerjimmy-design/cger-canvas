import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AudioLines, Mic, PhoneOff } from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { useAgentStore } from "@workbench/stores/use-agent-store";
import { listen, localSpeech, speak, supportsReading, supportsSpeech } from "./voice-engine";

type Options = {
    thread: string;
    locked: boolean;
    conversation: boolean;
    source: string;
    dictate: (words: string) => void;
    submit: (words: string) => Promise<string | undefined>;
};
type Call = { operation?: ReturnType<typeof listen>; interrupted?: boolean };
const states = { idle: "", starting: "正在准备麦克风…", listening: "你说，我在听…", waiting: "正在等回复…", speaking: "正在朗读…" };

export function useVoiceChat(options: Options) {
    const open = useAgentStore((s) => s.panelOpen && s.activeTab === "chat");
    const latest = useRef(options);
    useLayoutEffect(() => {
        latest.current = options;
    });
    const active = useRef<Call | null>(null);
    const [phase, show] = useState<keyof typeof states>("idle");
    const [words, preview] = useState("");
    const [error, warn] = useState("");
    const talking = phase !== "idle";
    const conversation = options.conversation && supportsReading;
    function end() {
        const previous = active.current;
        active.current = null;
        previous?.operation?.stop();
        show("idle");
        preview("");
    }
    useLayoutEffect(() => {
        warn("");
        return end;
    }, [open, options.thread]);
    useEffect(() => {
        const hidden = () => {
            if (document.hidden) end();
        };
        document.addEventListener("visibilitychange", hidden);
        window.addEventListener("pagehide", end);
        return () => {
            document.removeEventListener("visibilitychange", hidden);
            window.removeEventListener("pagehide", end);
        };
    }, []);
    async function start() {
        if (active.current || !open || options.locked) return;
        if (!supportsSpeech) {
            warn(
                navigator.userAgent.includes("Windows")
                    ? "此浏览器没有语音识别，请点输入框按 Win + H 听写。"
                    : "此浏览器没有语音识别，请使用系统听写。",
            );
            return;
        }
        const privacy = localSpeech ? "在 Mac 本机识别普通话，不保存录音。" : "浏览器可能将录音交给其语音识别服务。";
        if (
            !confirm(
                (conversation ? "开始语音对话？" : "开始语音输入？") +
                    "\n" +
                    privacy +
                    "\n" +
                    (conversation
                        ? "停顿后自动发送文字，" + options.source + "。回复将朗读，读完继续听。点结束即可关闭。"
                        : "本次只把文字放入输入框，由你确认发送。"),
            )
        )
            return;
        const call: Call = {};
        active.current = call;
        warn("");
        try {
            while (active.current === call) {
                show("starting");
                preview("");
                call.operation = listen((text) => {
                    if (active.current === call) {
                        show("listening");
                        preview(text);
                    }
                });
                const text = (await call.operation.result).trim();
                if (active.current !== call || !text) return;
                call.operation = undefined;
                preview("");
                if (/^(结束语音(对话)?|挂断|停止语音|结束通话)[。！!？?]?$/.test(text)) return;
                const current = latest.current;
                if (
                    !conversation ||
                    !current.conversation ||
                    current.locked ||
                    current.source !== options.source ||
                    /生成(?:图片|视频|一张|一段)|生图|扣费|下单|删除|发布|清空/.test(text)
                ) {
                    current.dictate(text);
                    return;
                }
                show("waiting");
                const answer = await current.submit(text);
                if (active.current !== call || !answer) return;
                show("speaking");
                call.interrupted = false;
                call.operation = speak(answer);
                try {
                    await call.operation.result;
                } catch (e) {
                    if (!call.interrupted) throw e;
                }
                if (active.current !== call) return;
                if (!latest.current.conversation || latest.current.locked || latest.current.source !== options.source) return;
            }
        } catch (e) {
            if (active.current === call)
                warn(e instanceof Error ? e.message : typeof e === "string" ? e : "语音未能启动，请检查麦克风。");
        } finally {
            if (active.current === call) end();
        }
    }
    const label = conversation ? "语音对话" : "语音输入";
    const button = talking ? null : (
        <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="agent-panel-action"
            aria-label={label}
            title={label}
            disabled={options.locked}
            onClick={() => void start()}
        >
            {conversation ? <AudioLines className="size-4" /> : <Mic className="size-4" />}
        </Button>
    );
    const bar = talking ? (
        <div className="my-2 flex items-center gap-2 rounded-xl bg-muted px-3 py-2 text-xs">
            <AudioLines className="size-4 shrink-0 animate-pulse text-emerald-500" />
            <span className="max-h-20 min-w-0 flex-1 overflow-auto break-words" role="status">
                {words || states[phase]}
            </span>
            {phase === "listening" && (
                <button
                    type="button"
                    disabled={!words}
                    className="whitespace-nowrap disabled:opacity-50"
                    onClick={() => active.current?.operation?.finish?.()}
                >
                    说完了
                </button>
            )}
            {phase === "speaking" && (
                <button
                    type="button"
                    className="whitespace-nowrap"
                    onClick={() => {
                        const c = active.current;
                        if (c) {
                            c.interrupted = true;
                            c.operation?.stop();
                        }
                    }}
                >
                    打断
                </button>
            )}
            <button
                type="button"
                aria-label="结束语音"
                title="结束语音"
                className="flex shrink-0 items-center gap-1 rounded-full bg-red-600 px-2 py-1 text-white"
                onClick={end}
            >
                <PhoneOff className="size-3.5" />
                结束
            </button>
        </div>
    ) : error ? (
        <p role="alert" className="my-2 text-xs">
            {error}
        </p>
    ) : null;
    return { button, bar, talking };
}
