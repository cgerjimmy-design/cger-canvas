import { useEffect, useState } from "react";
import { clients, post } from "./bridge";

type Props = {
    project: string;
    provider: string;
    error: string;
    retry: () => void;
    handoff?: () => void;
};

// Recheck the directory only. Returning from login must never repeat a generation.
export function SubscriptionHelp({ project, provider, error, retry, handoff }: Props) {
    const [notice, notify] = useState("");
    const [repairing, setRepairing] = useState(false);
    const [missing, setMissing] = useState(false);
    const official = clients.find(([id]) => id === provider);
    useEffect(() => {
        const recheck = () => {
            if (!repairing && document.visibilityState === "visible") retry();
        };
        window.addEventListener("online", recheck);
        window.addEventListener("focus", recheck);
        return () => {
            window.removeEventListener("online", recheck);
            window.removeEventListener("focus", recheck);
        };
    }, [retry, repairing]);
    async function repair() {
        setRepairing(true);
        notify("正在检查本机环境，缺少组件时会请你确认。");
        try {
            await post(project, "repairCodex", { provider: "codex" });
            retry();
        } catch (e) {
            notify(e instanceof Error ? e.message : String(e));
        } finally {
            setRepairing(false);
        }
    }
    const open = async () => {
        if (!(await post<boolean>(project, "open", { provider }).catch(() => false))) setMissing(true);
    };
    const starter = "请在本地电脑模式开启 CGER 画布接单。只调用 cger_canvas 的 canvas_doubao_receive 等待任务，用 canvas_doubao_reply 把原 id 和纯文字答案 text 回传。不要打开画布项目、文件或调用其他工具。每次回传后再等待下一单，用户说停止或工具出错时结束。";
    async function startDoubao() {
        try {
            await navigator.clipboard.writeText(starter);
            notify("已复制接单指令。在豆包新对话选择「本地电脑」，粘贴发送一次，再回画布。");
            await open();
        } catch {
            notify(starter);
        }
    }
    const unavailable = /未安装|未找到|Node.js/.test(error);
    return (
        <div className="rounded-lg bg-muted p-2 text-xs leading-5">
            <p role="alert">{error}</p>
            <div className="mt-1 flex flex-wrap items-center gap-2">
                <button type="button" disabled={repairing} onClick={retry} className="rounded-md bg-primary px-2 py-1 text-primary-foreground">
                    检测并重连
                </button>
                {provider === "codex" && /Windows/i.test(navigator.userAgent) && unavailable && (
                    <button type="button" disabled={repairing} onClick={() => void repair()} className="underline">
                        {repairing ? "正在复检…" : "检测并安装缺失组件"}
                    </button>
                )}
                {provider === "doubao" && (
                    <button type="button" className="underline" onClick={() => void startDoubao()}>
                        复制接单指令并打开豆包
                    </button>
                )}
                {official && (provider !== "doubao" || missing) &&
                    (missing || unavailable ? (
                        <a href={official[2]} target="_self" rel="noreferrer" className="underline">
                            前往官网
                        </a>
                    ) : (
                        <button type="button" onClick={() => void open()} className="underline">
                            打开 {official[1]}
                        </button>
                    ))}
                {handoff && (
                    <button type="button" onClick={handoff} className="underline">
                        改用桌面转交
                    </button>
                )}
            </div>
            {notice && <p role="status" className="select-text">{notice}</p>}
            {provider === "minimax" && unavailable && (
                <a className="block underline" href="https://github.com/MiniMax-AI/minimax-code" target="_self" rel="noreferrer">
                    官方 mcode 安装与登录说明
                </a>
            )}
            <small>{missing ? "未找到官方客户端。" : ""}返回画布时自动检测，草稿保留，不会重发任务。</small>
        </div>
    );
}
