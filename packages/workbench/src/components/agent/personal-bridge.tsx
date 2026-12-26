import { installer } from "./connector.mjs";
import { hasHost, post } from "../canvas/work/bridge";
import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Plus, FolderOpen, PlugZap, Download, Copy, Cable, Settings2 } from "lucide-react";
import { mediaTransfer } from "@workbench/lib/agent/personal-transfer";
import { useCopyText } from "@workbench/hooks/use-copy-text";
import { useCanvasStore } from "@workbench/stores/canvas/use-canvas-store";
import { catalog, parsePersonal } from "@infinite-canvas/shared/canvas/tools/personal";

const native = (
    window as unknown as {
        webkit?: { messageHandlers?: { canvasLink?: { postMessage: (e: Record<string, unknown>) => Promise<unknown> } } };
    }
).webkit?.messageHandlers?.canvasLink;
const isWin = /Windows/i.test(navigator.userAgent);
type Folder = FileSystemDirectoryHandle & { values: () => AsyncIterableIterator<FileSystemHandle> };
const useLink = create<{ connected: boolean; readonly: boolean; message: string; last: string; testId?: string; testedAt?: string }>(
    () => ({
        connected: false,
        readonly: localStorage.getItem("cger:mcp-mode") === "read",
        message: "",
        last: "",
    }),
);
const note = (message: string) => useLink.setState({ message });
// File changes only wake the serial reader. They never dispatch operations directly.
type FolderObserver = { observe: (folder: Folder) => Promise<void>; disconnect: () => void };
function inboxSignal(dir?: Folder) {
    let observer: FolderObserver | undefined;
    let waiting: (() => void) | undefined;
    let dirty = false;
    let interval = 450;
    const notify = () => {
        dirty = true;
        waiting?.();
    };
    if (dir) window.addEventListener("focus", notify);
    const Observer = (window as unknown as { FileSystemObserver?: new (fn: () => void) => FolderObserver }).FileSystemObserver;
    if (dir && Observer) {
        try {
            observer = new Observer(notify);
            void observer.observe(dir).then(notify, () => observer?.disconnect());
        } catch {
            observer?.disconnect();
        }
    }
    return {
        active() { interval = 8; },
        wait() {
            if (dirty) {
                dirty = false;
                return;
            }
            const ms = dir ? interval : 260;
            interval = Math.min(450, interval * 2);
            return new Promise<void>((resolve) => {
                const timer = setTimeout(done, ms);
                function done() {
                    clearTimeout(timer);
                    waiting = undefined;
                    dirty = false;
                    resolve();
                }
                waiting = done;
            });
        },
        close() {
            if (dir) window.removeEventListener("focus", notify);
            observer?.disconnect();
            waiting?.();
        },
    };
}
let current = "";
let folder: Folder | undefined;
const valid = /^[qr]-[a-f0-9-]{36}\.json$/;
async function write(dir: Folder, name: string, data: string) {
    const file = await dir.getFileHandle(name, { create: true });
    const output = await file.createWritable();
    await output.write(data);
    await output.close();
}
async function poll(dir: Folder | undefined, instance: string) {
    if (native) return native.postMessage({ op: "poll", instance, wait: true }) as Promise<{ id: string; text: string } | { idle: true } | false>;
    if (!dir) throw Error();
    const ready = JSON.parse(await (await (await dir.getFileHandle("ready.json")).getFile()).text());
    if (ready.instance !== instance) throw Error();
    for await (const item of dir.values()) {
        if (item.kind !== "file" || !valid.test(item.name)) continue;
        try {
            const file = await (item as FileSystemFileHandle).getFile();
            if (Date.now() - file.lastModified > 120000) {
                await dir.removeEntry(file.name);
                continue;
            }
            if (item.name.startsWith("r-") || file.size > 50 * 1024 * 1024) continue;
            const text = await file.text();
            await dir.removeEntry(item.name);
            return { id: file.name.slice(2, -5), text };
        } catch (e) {
            if ((e as Error).name !== "NotFoundError") throw e;
        }
    }
    return false;
}
async function serve(instance: string, dir?: Folder) {
    const signal = inboxSignal(dir);
    try {
        await processInbox(instance, dir, signal);
    } finally {
        signal.close();
    }
}
async function processInbox(instance: string, dir: Folder | undefined, signal: ReturnType<typeof inboxSignal>) {
    while (current === instance) {
        const item = await poll(dir, instance);
        if (current !== instance) return;
        if (!item) {
            await signal.wait();
            continue;
        }
        if ("idle" in item) continue; // Native long poll already waited.
        signal.active();
        let request;
        try {
            request = JSON.parse(item.text);
        } catch {
            continue;
        }
        const { id, expires, name, upload } = request;
        if (
            !/^[a-f0-9-]{36}$/.test(id) ||
            id !== item.id ||
            request.instance !== instance ||
            !Number.isSafeInteger(expires) ||
            expires < Date.now() ||
            expires > Date.now() + 45000
        )
            continue;
        let payload;
        try {
            const args = parsePersonal(name, request.args);
            const guard = () => {
                if (current !== instance || Date.now() >= expires) throw Error("LINK_EXPIRED");
                if (useLink.getState().readonly && !catalog[name].read) throw Error("READ_ONLY");
                if (!useCanvasStore.getState().hydrated) throw Error("LOADING");
            };
            guard();
            const { dispatch } = await import("@workbench/lib/agent/personal-canvas");
            guard();
            const allowed = () => {
                if (current !== instance || useLink.getState().readonly) throw Error("LINK_EXPIRED");
            };
            payload = await dispatch(name, args, mediaTransfer(native, dir, instance, id, upload, allowed), guard, allowed);
            useLink.setState({ last: name + " · " + new Date().toLocaleTimeString() });
        } catch (e) {
            const msg = e instanceof Error ? e.message : "";
            payload = { error: /^[A-Z0-9_]{2,80}$/.test(msg) ? msg : "操作未完成，请检查画布、参数和连接状态。" };
        }
        if (instance !== current || Date.now() > expires) continue;
        const text = JSON.stringify({ id, instance, ...payload });
        if (native) await native.postMessage({ op: "result", instance, id, text });
        else if (dir) await write(dir, "r-" + id + ".json", text);
        if (name === "canvas_command_get" && !("error" in payload) && current === instance) {
            const { testId } = useLink.getState();
            if (testId && testId === request.args?.commandId)
                useLink.setState({ testId: undefined, testedAt: new Date().toLocaleTimeString() });
        }
    }
}
async function disconnect() {
    const instance = current;
    current = "";
    useLink.setState({ connected: false, last: "", testId: undefined, testedAt: undefined });
    if (native) await native.postMessage({ op: "disconnect", instance }).catch(() => {});
    else if (folder) {
        try {
            const data = await (await (await folder.getFileHandle("ready.json")).getFile()).text();
            if (JSON.parse(data).instance === instance) await write(folder, "ready.json", "{}");
        } catch {
            /* Permission may have been revoked. */
        }
    }
    folder = undefined;
}
async function connect() {
    const instance = crypto.randomUUID();
    try {
        if (native) await native.postMessage({ op: "ready", instance });
        else {
            const picker = (window as unknown as { showDirectoryPicker?: (opts: object) => Promise<Folder> }).showDirectoryPicker;
            if (!picker) return note("请用新版 Chrome 或 Edge 打开此文件。");
            const dir = await picker.call(window, { mode: "readwrite", id: "cger-mcp" });
            if (dir.name !== "CGER-Canvas-MCP") return note("请选择安装器创建的 CGER-Canvas-MCP 专用文件夹。");
            await write(dir, "ready.json", JSON.stringify({ instance }));
            folder = dir;
        }
        current = instance;
        localStorage.removeItem("cger:mcp-off");
        useLink.setState({ connected: true, message: "", testId: undefined, testedAt: undefined });
        await serve(instance, folder);
    } catch (e) {
        if (current && current !== instance) return;
        current = "";
        useLink.setState({
            connected: false,
            message: (e as Error)?.name === "AbortError" ? "已取消" : "连接中断，请检查文件夹权限后重连。",
        });
    }
}
export function PersonalBridge() {
    useEffect(() => {
        if (!native || location.protocol !== "file:") return;
        const timer = setTimeout(() => {
            if (!current && !localStorage.getItem("cger:mcp-off")) void connect();
        }, 150);
        return () => clearTimeout(timer);
    }, []);
    return null;
}

// The downloaded script contains the full, readable connector. It uses only
// the user's existing Node installation. No download or background service.
async function download(client: string) {
    const raw = document.getElementById("mcp-package")!.textContent!.trim();
    const compressed = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
    const code = await new Response(new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([installer(client, isWin, code)], { type: "application/octet-stream" }));
    a.download = "CGER-" + client + (isWin ? ".cmd" : ".command");
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    note(
        isWin
            ? "已请求下载 Windows 安装器。请打开浏览器的下载记录，双击 .cmd 完成安装，再连接它显示的文件夹。"
            : "在终端输入 sh 和空格，拖入下载的 .command 并回车。随后选择它显示的文件夹。",
    );
}
const clients = [
    ["codex", "Codex"],
    ["claude", "Claude Desktop"],
    ["antigravity", "Antigravity · 反重力"],
    ["minimax", "MiniMax Code"],
] as const;
const manual = {
    doubao: {
        title: "豆包桌面版",
        sub: "本地电脑 · 自定义连接器",
        steps: "登录豆包，打开「插件 · 技能」→「添加」→「新建自定义连接器」。",
    },
    deepseek: {
        title: "DeepSeek Harness",
        sub: "官方桌面版 · MCP 服务器",
        steps: "打开 DeepSeek Harness，在「插件」的「连接器」标签中选择「添加 MCP 服务器」。",
    },
} as const;
type Desktop = keyof typeof manual;
type Entry = { command: string; args: [string] };
async function parameters(client: Desktop): Promise<Entry | null> {
    if (native) return (await native.postMessage({ op: "parameters", client })) as Entry;
    if (!folder) return null;
    try {
        const file = await (await folder.getFileHandle("cger-connection.json")).getFile();
        if (file.size > 8192) return null;
        const result = JSON.parse(await file.text());
        if (
            typeof result.command !== "string" ||
            !Array.isArray(result.args) ||
            result.args.length !== 1 ||
            typeof result.args[0] !== "string"
        )
            return null;
        const safe = (path: string) =>
            !/[\x00-\x1f"<>|]/.test(path) && !path.split(/[\\/]/).includes("..") && /^(?:[A-Za-z]:[\\/]|\/)/.test(path);
        if (
            !safe(result.command) ||
            !safe(result.args[0]) ||
            !/[\\/]node(?:\.exe)?$/i.test(result.command) ||
            !/[\\/]\.cger-canvas[\\/]cger-canvas-mcp\.cjs$/.test(result.args[0])
        )
            return null;
        return result as Entry;
    } catch {
        return null;
    }
}
function DoubaoTest() {
    const copy = useCopyText();
    const { connected, testId, testedAt } = useLink();
    async function test() {
        const id = "doubao_" + crypto.randomUUID();
        const prompt =
            '只调用一次 cger_canvas 的 canvas_command_get，参数 {"commandId":"' +
            id +
            '"}。仅回复返回的 status，不读项目或素材，不写入，不执行其他操作。';
        if (!(await copy(prompt, "请在豆包的本地电脑任务中粘贴并发送"))) return;
        useLink.setState({ testId: id, testedAt: undefined });
        if (hasHost && !(await post<boolean>("", "open", { provider: "doubao" }).catch(() => false)))
            note("测试指令已复制，请手动打开豆包桌面版。");
    }
    return (
        <div className="space-y-2 border-t pt-3 text-xs leading-5">
            <p>在豆包新建工作任务，选择「本地电脑」，粘贴并发送测试指令。只查随机单号，使用豆包额度。</p>
            <Button size="sm" variant="outline" disabled={!connected} onClick={() => void test()}>
                <Copy className="size-3.5" />
                {hasHost ? "复制测试并打开豆包" : "复制测试指令"}
            </Button>
            <p role="status" className="text-muted-foreground">
                {!connected
                    ? "请先连接画布 MCP。"
                    : testedAt
                      ? "画布已收到本次查询并发回结果 · " + testedAt
                      : testId
                        ? "等待本次查询。未收到时，请到豆包「插件 · 技能」→「管理」→「连接器」开启 cger_canvas。"
                        : null}
            </p>
            {(testedAt || testId) && <p>测试单号没有订单，豆包回复 not_found 即符合预期。</p>}
        </div>
    );
}
function SetupFields({ client, entry }: { client: Desktop; entry: Entry }) {
    const copy = useCopyText();
    const info = manual[client];
    return (
        <div className="space-y-3 rounded-xl border bg-muted/40 p-4">
            <h4 className="font-medium">{info.title} · 本机连接参数</h4>
            <p className="text-xs leading-5 text-muted-foreground">
                {info.steps}传输类型选 STDIO，参数整行作为一项，环境变量留空。保存并确认本地命令。
            </p>
            {[
                ["名称", "cger_canvas"],
                ["命令", entry.command],
                ["参数", entry.args[0]],
            ].map(([name, value]) => (
                <div className="flex items-center gap-3" key={name}>
                    <span className="shrink-0 text-xs text-muted-foreground">{name}</span>
                    <code className="min-w-0 flex-1 select-all break-all rounded-md bg-background px-2 py-1.5 text-xs">{value}</code>
                    <Button size="sm" variant="ghost" onClick={() => void copy(value, name + "已复制")}>
                        <Copy className="size-3.5" />
                        复制{name}
                    </Button>
                </div>
            ))}
            {client === "doubao" ? (
                <DoubaoTest />
            ) : (
                <p className="text-xs text-muted-foreground">
                    保存后在{info.title}发送「请调用 canvas_capabilities 检查画布连接」。最近调用会显示在本页。
                </p>
            )}
        </div>
    );
}
export async function installCanvasClient(client: string) {
    if (native) return String(await native.postMessage({ op: "install", client }));
    await download(client);
    return useLink.getState().message;
}

export function PersonalSettings() {
    const { connected, message, readonly, last } = useLink();
    const [pending, setPending] = useState("");
    const [target, setTarget] = useState("");
    const [desktop, setDesktop] = useState<boolean>();
    const [result, setResult] = useState("");
    const feedback = useRef<HTMLDivElement>(null);
    const windowsDesktop = isWin && !!native;
    const copy = useCopyText();
    useEffect(() => {
        if (windowsDesktop) void native?.postMessage({ op: "checkCodex" }).then((ok) => setDesktop(!!ok)).catch(() => {});
    }, [windowsDesktop]);
    useEffect(() => {
        if (result) feedback.current?.scrollIntoView({ block: "nearest" });
    }, [result]);
    const [selection, select] = useState<Desktop | null>(null);
    const [entry, setEntry] = useState<Entry | null>(null);
    useEffect(() => {
        let stale = false;
        if (!selection || (!connected && !native)) {
            setEntry(null);
            return;
        }
        parameters(selection)
            .then((value) => {
                if (!stale) setEntry(value);
            })
            .catch(() => {
                if (!stale) note("请检查 Node.js 和本机连接器。");
            });
        return () => {
            stale = true;
        };
    }, [selection, connected]);
    async function prepare(client: Desktop) {
        setResult("");
        setTarget("");
        setPending(client);
        select(client);
        setEntry(null);
        note("");
        try {
            const value = await parameters(client);
            if (value) setEntry(value);
            else if (!native) await download(client);
        } catch (e) {
            note(String(e).slice(0, 200));
        } finally {
            setPending("");
        }
    }
    async function install(client: string, getDesktop = false) {
        select(null);
        setTarget(client);
        setPending(client);
        note("");
        setResult(native ? "请在系统窗口确认，正在检查本机环境…" : "正在准备安装器…");
        try {
            if (getDesktop && native) {
                await native.postMessage({ op: "installDesktop" });
                setDesktop(true);
            }
            const message = (await installCanvasClient(client)).trim();
            if (!windowsDesktop || !native || client !== "codex" || message.includes("取消")) {
                setResult(message);
                return;
            }
            const status = message.includes("配置已存在") ? "已核对现有配置。" : "配置已写入并回读。";
            if (!useLink.getState().connected) {
                setResult(status + "请点击「启用 MCP」，再点一次安装进行自检。");
                return;
            }
            setResult(status + "正在检查画布能否响应…");
            const ok = await native.postMessage({ op: "verifyLink" }).catch(() => false);
            setResult(status + (ok
                ? "本机画布自检通过。请完全退出并重新打开 Codex，在新对话中发送测试指令。"
                : "画布暂未回应。请断开再启用 MCP，然后重试。"));
        } catch (e) {
            setResult(e instanceof Error ? e.message : String(e));
        } finally {
            setPending("");
        }
    }
    return (
        <section className="space-y-4 text-sm">
            <header className="flex items-center gap-3">
                <Cable className="size-5" />
                <h3 className="text-base font-semibold">连接 AI 助手</h3>
                <span className="ml-auto flex items-center gap-1.5 text-xs">
                    <span className={"size-2 rounded-full " + (connected ? "bg-emerald-500" : "bg-stone-400")} />
                    {connected ? "画布已就绪" : "尚未连接"}
                </span>
            </header>
            <p className="text-xs leading-5 text-muted-foreground">
                允许已连接的助手读取画布和素材、创建节点与分镜。生成会在画布中再次确认。只连接信任的客户端。无需开放端口，使用时保持画布打开。
            </p>
            <div className="flex flex-wrap items-center gap-2">
                <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                        if (connected) {
                            localStorage.setItem("cger:mcp-off", "1");
                            void disconnect();
                        } else void connect();
                    }}
                >
                    <PlugZap className="size-4" />
                    {connected ? "断开 MCP" : native ? "启用 MCP" : "连接 MCP 文件夹"}
                </Button>
                {connected && native && (
                    <Button size="sm" variant="ghost" onClick={() => void native.postMessage({ op: "folder", instance: current })}>
                        <FolderOpen className="size-4" />
                        素材目录
                    </Button>
                )}
                <label className="ml-auto flex items-center gap-2 text-xs">
                    <input
                        type="checkbox"
                        checked={readonly}
                        onChange={(e) => {
                            useLink.setState({ readonly: e.target.checked });
                            localStorage.setItem("cger:mcp-mode", e.target.checked ? "read" : "edit");
                        }}
                    />
                    只读模式
                </label>
            </div>
            {last && <p className="text-xs text-muted-foreground">最近调用　{last}</p>}
            {!native && (
                <p className="rounded-lg bg-muted p-3 text-xs leading-5">
                    使用新版 Chrome 或 Edge 和 Node.js 22+。首次下载并运行对应安装器，再点「连接 MCP 文件夹」选择个人目录下的
                    CGER-Canvas-MCP。每次重新打开网页需重新连接。
                </p>
            )}
            <div className="grid gap-2 [grid-template-columns:repeat(auto-fit,minmax(min(100%,150px),1fr))]">
                {clients.map(([id, title]) => (
                    <div key={id} className="flex flex-col items-start gap-3 rounded-xl border p-3">
                        <div className="font-medium">{title}</div>
                        <Button size="sm" variant="outline" disabled={!!pending} onClick={() => void install(id)}>
                            {native ? <Plus className="size-3.5" /> : <Download className="size-3.5" />}
                            {pending === id ? "处理中…" : native ? "一键安装" : "下载安装器"}
                        </Button>
                        {id === "codex" && windowsDesktop && desktop === false && (
                            <div className="text-xs leading-5">
                                未检测到官方桌面版。
                                <button className="cursor-pointer underline" disabled={!!pending} onClick={() => void install(id, true)}>
                                    安装 Codex 并连接
                                </button>
                            </div>
                        )}
                        {target === id && result && (
                            <div role="status" ref={feedback} className="w-full select-text break-words rounded-md bg-muted p-2 text-xs leading-5">
                                {result}
                                {id === "codex" && !pending && result.includes("自检通过") && (
                                    <button className="mt-1 block cursor-pointer underline" type="button"
                                        onClick={() => void copy("请调用 canvas_capabilities 检查 CGER 画布连接，报告是否连通，不执行生成。")}>
                                        复制测试指令
                                    </button>
                                )}
                            </div>
                        )}
                    </div>
                ))}
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
                {(Object.keys(manual) as Desktop[]).map((id) => (
                    <div
                        key={id}
                        className={
                            "flex flex-wrap items-center justify-between gap-3 rounded-xl border p-3 " +
                            (selection === id ? "border-foreground/40 bg-muted/40" : "")
                        }
                    >
                        <div>
                            <div className="font-medium">{manual[id].title}</div>
                            <p className="mt-1 text-xs text-muted-foreground">{manual[id].sub}</p>
                        </div>
                        <Button size="sm" variant="outline" disabled={!!pending} onClick={() => void prepare(id)}>
                            <Settings2 className="size-3.5" />
                            {native || connected ? "一键准备" : "下载连接器"}
                        </Button>
                    </div>
                ))}
            </div>
            {selection && entry && <SetupFields client={selection} entry={entry} />}
            {selection && !entry && !native && (
                <p className="text-xs leading-5 text-muted-foreground">
                    {manual[selection].steps}运行下载的连接器后，连接上方 MCP
                    文件夹即可逐项复制本机参数。若文件夹已经连接，点「一键准备」读取参数。
                </p>
            )}
            {message && !result && (
                <p role="status" className="rounded-lg bg-muted p-3 text-xs leading-5">
                    {message}
                </p>
            )}
            <div className="space-y-1 text-xs leading-5 text-muted-foreground">
                <p>
                    {windowsDesktop ? "Windows 桌面版内置 Node.js，缺失时可按提示补装。" : "本地 MCP 需要 Node.js 22+。"}Codex、Claude Desktop、反重力和 MiniMax Code 安装前会备份已有配置，安装后请重启对应客户端。
                </p>
                <p>
                    MiniMax Code 重启后，在插件 → MCP 服务器确认 cger_canvas 已启用。新建对话输入「请调用 canvas_capabilities
                    检查画布连接」。
                </p>
                <p>豆包和 DeepSeek Harness 在各自官方桌面端内保存并授权。连接参数不含模型 Key 或对象存储密钥。</p>
                <p>把本机素材放到 CGER-Canvas-MCP 下的 inbox，下载结果会保存到 outbox。大文件分块传输，受本机空间和浏览器存储配额限制。</p>
            </div>
        </section>
    );
}
