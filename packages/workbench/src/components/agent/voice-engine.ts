type SpeechInput = {
    lang: string;
    interimResults: boolean;
    continuous: boolean;
    onresult: (event: { results: ArrayLike<{ 0: { transcript: string }; isFinal: boolean }> }) => void;
    onend: () => void;
    onstart: () => void;
    onerror: (event: { error: string }) => void;
    start(): void;
    stop(): void;
    abort(): void;
};
type Recognition = new () => SpeechInput;
const platform = window as unknown as {
    webkit?: { messageHandlers?: { canvasVoice?: { postMessage(data: Record<string, string>): Promise<unknown> } } };
    SpeechRecognition?: Recognition;
    webkitSpeechRecognition?: Recognition;
};
const native = platform.webkit?.messageHandlers?.canvasVoice;
const Recognizer = platform.SpeechRecognition || platform.webkitSpeechRecognition;
export const localSpeech = !!native;
export const supportsSpeech = !!(native || Recognizer);
export const supportsReading = !!(native || (window.speechSynthesis && window.SpeechSynthesisUtterance));

type Update = (text: string) => void;
type Operation<T> = { result: Promise<T>; stop: () => void; finish?: () => void };

function mac(op: "listen" | "speak", text: string, update?: Update): Operation<string> {
    const id = crypto.randomUUID();
    const progress = (event: Event) => {
        const detail = (event as CustomEvent).detail;
        if (detail?.id === id && typeof detail.text === "string") update?.(detail.text);
    };
    window.addEventListener("cger-voice", progress);
    const result = native!
        .postMessage({ op, id, text })
        .then((value) => (typeof value === "string" ? value : ""))
        .finally(() => window.removeEventListener("cger-voice", progress));
    const send = (cmd: string) => void native!.postMessage({ id, op: cmd }).catch(() => {});
    return { result, stop: () => send("stop"), finish: () => send("finish") };
}

export function listen(update: Update): Operation<string> {
    if (native) return mac("listen", "", update);
    if (!Recognizer) throw Error("请使用支持语音识别的浏览器，或使用系统听写。");
    const engine = new Recognizer();
    engine.lang = "zh-CN";
    engine.continuous = false;
    engine.interimResults = true;
    let final = "";
    const result = new Promise<string>((resolve, reject) => {
        engine.onstart = () => update("");
        engine.onresult = (e) => {
            const parts = Array.from(e.results);
            update(parts.map((item) => item[0].transcript).join(""));
            if (parts.every((item) => item.isFinal))
                final = parts
                    .map((item) => item[0].transcript)
                    .join("")
                    .trim();
        };
        engine.onend = () => (final ? resolve(final) : reject(Error("没听清，请点麦克风再试。")));
        engine.onerror = (e) =>
            reject(
                Error(
                    ["not-allowed", "service-not-allowed"].includes(e.error)
                        ? "请允许当前页面使用麦克风和语音识别。如果本地文件被限制，可用系统听写。"
                        : e.error === "audio-capture"
                          ? "未找到麦克风，请检查声音输入设备。"
                          : e.error === "network"
                            ? "浏览器语音服务连接失败，请检查网络或使用系统听写。"
                            : "语音识别中断，请重试。",
                ),
            );
        engine.start();
    });
    return { result, stop: () => engine.abort(), finish: () => engine.stop() };
}

export function speak(markdown: string): Operation<string> {
    const text = markdown
        .replace(/```[\s\S]*?```/g, "代码请在对话中查看。")
        .replace(/!?\[([^\]]*)\]\([^)]+\)/g, "$1")
        .replace(/https?:\/\/\S+/g, "链接")
        .replace(/[*#_`>]+/g, "")
        .trim();
    if (!text) throw Error("请在对话里查看本次结果。");
    if (native) return mac("speak", text);
    const line = new SpeechSynthesisUtterance(text);
    line.lang = "zh-CN";
    let done: () => void;
    const result = new Promise<string>((resolve, reject) => {
        done = () => resolve("");
        line.onend = done;
        line.onerror = () => reject(Error("朗读中断，文字回复已保留。"));
        speechSynthesis.speak(line);
    });
    return {
        result,
        stop: () => {
            done();
            speechSynthesis.cancel();
        },
    };
}
