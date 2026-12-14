import { useCallback, useRef, type CSSProperties } from "react";
import { Dialog } from "radix-ui";
import { ArrowUpCircle, Download, X } from "lucide-react";

import { useVersionCheck } from "@workbench/hooks/use-version-check";
import { APP_VERSION, GITHUB_URL } from "@workbench/constant/env";
import "./version-release-modal.css";

function getTagColor(type: string) {
    if (type === "新增" || type === "Added") return "green";
    if (type === "修复" || type === "Fixed") return "red";
    if (type === "调整" || type === "Changed") return "blue";
    if (type === "文档" || type === "Docs") return "purple";
    return "default";
}

type VersionReleaseModalProps = {
    className?: string;
    style?: CSSProperties;
};

export function VersionReleaseModal({ className, style }: VersionReleaseModalProps) {
    const { open, setOpen, latest, failed, installation, releases, checking, hasNewVersion, checkLatestRelease } = useVersionCheck();
    const platform = /Win/i.test(navigator.platform) ? "Windows" : /Mac/i.test(navigator.platform) ? "macOS" : "网页版";
    const downloads = latest?.downloads.slice().sort((a, b) => Number(b.label === platform) - Number(a.label === platform));
    const trigger = useRef<HTMLButtonElement>(null);
    const scrollTop = useRef(0);
    const restoreScroll = useCallback((element: HTMLDivElement | null) => {
        if (element) element.scrollTop = scrollTop.current;
    }, []);

    return (
        <Dialog.Root open={open} onOpenChange={setOpen}>
            <Dialog.Trigger asChild>
                <button ref={trigger} type="button" title="查看版本更新" style={style}
                    className={className || "shrink-0 cursor-pointer text-xs font-medium text-stone-500 transition hover:text-stone-950 dark:text-stone-400 dark:hover:text-white"}>
                    {hasNewVersion && latest ? (
                        <span role="status" className="inline-flex items-center gap-1 whitespace-nowrap rounded-full bg-emerald-100 px-2 py-1 font-medium text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200">
                            <ArrowUpCircle className="size-3.5" />新版本 {latest.tag}
                        </span>
                    ) : APP_VERSION}
                </button>
            </Dialog.Trigger>
            <Dialog.Portal>
                <Dialog.Overlay className="fixed inset-0 z-[1000] bg-black/45" />
                <Dialog.Content aria-describedby={undefined}
                    onOpenAutoFocus={(event) => {
                        if (trigger.current?.matches(":focus-visible") && event.currentTarget instanceof HTMLElement) {
                            event.preventDefault();
                            event.currentTarget.focus({ preventScroll: true });
                        }
                    }}
                    className="workbench-dialog fixed left-1/2 top-1/2 z-[1000] flex max-h-[calc(100dvh_-_16px)] w-[calc(100%_-_16px)] max-w-[680px] -translate-x-1/2 -translate-y-1/2 flex-col rounded-[8px] bg-(--workbench-elevated-panel) px-6 py-5 text-(--workbench-elevated-text) outline-none focus-visible:outline-3 focus-visible:outline-offset-1 focus-visible:outline-primary">
                    <Dialog.Close aria-label="关闭" className="absolute right-3 top-3 grid size-8 cursor-pointer place-items-center rounded text-current/50 transition hover:bg-muted hover:text-current">
                        <X aria-hidden className="size-5" />
                    </Dialog.Close>
                    <Dialog.Title className="mb-4 flex shrink-0 items-center gap-2 text-base font-semibold leading-6"><img src="/logo.svg" alt="" width="32" height="32" />CGER 无限画布</Dialog.Title>
                    <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
                        <span className="text-current/70">当前版本 {APP_VERSION}</span>
                        {latest && !failed ? <span className="font-medium">{hasNewVersion ? "发现新版本 " + latest.tag : "暂无更新"}</span> : null}
                        <button type="button" disabled={checking} onClick={() => void checkLatestRelease(true)}
                            className="ml-auto cursor-pointer rounded-md border border-current/20 px-3 py-1.5 text-xs hover:bg-muted disabled:opacity-60">
                            {checking ? "检查中…" : "检查更新"}
                        </button>
                    </div>
                    {hasNewVersion && installation ? (
                        <p role="status" className="mb-3 rounded-md bg-muted px-3 py-2 text-sm leading-6">
                            {({
                                loading: "正在后台下载并校验安装包，可继续使用画布。",
                                ready: "安装包已校验。正常退出画布后自动备份并安装，下次打开生效。",
                                retry: "上次未能安装，已保留原版。请确认应用目录可写，正常退出后会再次安装。",
                                failed: "自动更新未就绪。请检查网络和磁盘空间，点「检查更新」重试，或手动下载安装。",
                                browser: "单文件网页版需要手动下载。请备份画布后在原位置替换文件。",
                            })[installation]}
                        </p>
                    ) : null}
                    {failed ? <p role="status" className="mb-3 text-sm text-amber-700 dark:text-amber-300">
                        暂时无法检查更新。{latest ? "上次查到的版本为 " + latest.tag + "。" : ""}请重试或打开 GitHub 查看。
                    </p> : null}
                    <div className="mb-4 flex flex-wrap items-center gap-2">
                        {hasNewVersion && downloads?.map(({ label, url }, i) => (
                            <a key={label} href={url} target="_blank" rel="noreferrer"
                                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-2 text-sm ${i === 0 && label === platform ? "bg-primary text-primary-foreground" : "border border-current/20 hover:bg-muted"}`}>
                                <Download className="size-4" />下载 {label === "网页版" ? label : label + " 版"}
                            </a>
                        ))}
                        <a className="text-xs text-current/70 hover:underline" href={GITHUB_URL + "/releases/latest"} target="_blank" rel="noreferrer">GitHub 正式发布页 ↗</a>
                    </div>
                    <div ref={restoreScroll} role="region" aria-label="版本记录" tabIndex={0} onScroll={(event) => { scrollTop.current = event.currentTarget.scrollTop; }} className="min-h-0 max-h-[56vh] overflow-y-auto pr-2">
                        {hasNewVersion && latest ? (
                            <section className="mb-5 rounded-lg bg-muted/60 p-4 text-sm">
                                <h3 className="font-semibold">{latest.tag} 更新内容</h3>
                                <p className="mt-2 whitespace-pre-wrap break-words leading-6">{latest.notes || "本次更新详情请查看 GitHub 正式发布页。"}</p>
                                <p className="mt-3 text-xs text-current/70">升级前请先导出重要画布。网页版请保留原路径和浏览器配置。</p>
                            </section>
                        ) : null}
                        <ol className="release-timeline">
                            {/* 远程与本地版本列表切换时，保留正在阅读的时间线行作为滚动锚点。 */}
                            {releases.map((release, index) => (
                                <li key={index}>
                                    <div className="flex flex-wrap items-center gap-2">
                                        <span className="text-sm font-semibold text-stone-950 dark:text-stone-100">{release.version === "Unreleased" ? "未发布" : release.version}</span>
                                        <span className="text-xs text-stone-500 dark:text-stone-400">{release.date}</span>
                                        <div className="flex min-w-0 items-center gap-1.5">
                                            {!failed && release.version === latest?.tag ? <span className="release-tag" data-tone="green">最新</span> : null}
                                            {release.version === APP_VERSION ? <span className="release-tag">当前</span> : null}
                                        </div>
                                    </div>
                                    <div className="mt-2 space-y-1.5">
                                        {release.items.map((item, index) => (
                                            <div key={`${release.version}-${index}`} className="flex items-start gap-2 text-sm leading-6 text-stone-700 dark:text-stone-300">
                                                <span className="release-tag" data-tone={getTagColor(item.type)}>{item.type}</span>
                                                <span className="min-w-0 flex-1">{item.content}</span>
                                            </div>
                                        ))}
                                    </div>
                                </li>
                            ))}
                        </ol>
                    </div>
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
    );
}
