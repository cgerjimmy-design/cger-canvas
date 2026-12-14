import { useEffect, useState } from "react";
import { create } from "zustand";
import { APP_VERSION, GITHUB_REPO, GITHUB_URL } from "@workbench/constant/env";
import type { ReleaseInfo } from "@workbench/lib/release";
import { network } from "@workbench/services/network/runtime";

const releaseUrl = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
const versionPattern = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const packages = [
    ["Windows", "CGER-Canvas-Windows-Setup.exe"],
    ["macOS", "CGER-Canvas-macOS-universal.dmg"],
    ["网页版", "CGER-Canvas.html"],
] as const;
const history: ReleaseInfo[] = __APP_RELEASES__ || [];
const releases = location.protocol === "file:" ? history.filter((r) => r.version === APP_VERSION) : history;
const releaseInterval = 6 * 60 * 60 * 1000;
const minute = 60_000;
const versionUrl = "https://cgerjimmy-design.github.io/cger-canvas/version.txt";

function publicRequest(url: string) {
    return fetch(network.url(url), {
        cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(12000),
    });
}

function newer(tag: string) {
    const latest = versionPattern.exec(tag);
    const current = versionPattern.exec(APP_VERSION);
    if (!latest || !current) return false;
    for (let i = 1; i <= 3; i++) {
        if (latest[i] !== current[i]) return Number(latest[i]) > Number(current[i]);
    }
    return false;
}

async function readLatest() {
    const response = await publicRequest(releaseUrl);
    if (!response.ok) throw new Error("GitHub 暂时无法访问");
    const data = await response.json();
    const tag = data.tag_name;
    if (typeof tag !== "string" || !versionPattern.test(tag) || data.draft !== false || data.prerelease !== false || !Array.isArray(data.assets)) {
        throw new Error("没有可用的正式版本信息");
    }
    const downloads = packages.flatMap(([label, file]) => {
        const url = `${GITHUB_URL}/releases/download/${tag}/${file}`;
        return data.assets.some((a: { state: string; name: string; size: number; browser_download_url: string }) =>
            a.state === "uploaded" && a.name === file && a.size > 0 && a.browser_download_url === url) ? [{ label, url }] : [];
    });
    const notes = typeof data.body === "string" ? data.body.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/^#+\s+/gm, "").trim() : "";
    return { tag, notes, downloads };
}

type UpdateState = {
    installation?: "loading" | "ready" | "retry" | "failed" | "browser";
    latest?: Awaited<ReturnType<typeof readLatest>>;
    checking: boolean;
    failed: boolean;
    lastAttempt: number;
};

// Share a single request across the project list, canvas and settings.
const useUpdateState = create<UpdateState>(() => ({ checking: false, failed: false, lastAttempt: 0 }));

let preparing = false;
async function prepareUpdate() {
    const { latest, installation } = useUpdateState.getState();
    if (!latest || !newer(latest.tag) || preparing || installation === "ready" || installation === "retry") return;
    const host = (window as unknown as {
        webkit?: { messageHandlers?: { canvasSubscriptions?: {
            postMessage: (r: { op: string }) => Promise<{ next: string; failed: boolean }>;
        } } };
    }).webkit?.messageHandlers?.canvasSubscriptions;
    if (!host) {
        useUpdateState.setState({ installation: "browser" });
        return;
    }
    preparing = true;
    useUpdateState.setState({ installation: "loading" });
    try {
        const result = await host.postMessage({ op: "prepareUpdate" });
        if (latest.tag !== "v" + result.next) throw Error();
        useUpdateState.setState({ installation: result.failed ? "retry" : "ready" });
    } catch {
        useUpdateState.setState({ installation: "failed" });
    } finally {
        preparing = false;
        if (latest.tag !== useUpdateState.getState().latest?.tag) {
            useUpdateState.setState({ installation: undefined });
            void prepareUpdate();
        }
    }
}

async function checkLatestRelease(manual = false) {
    const { checking, lastAttempt } = useUpdateState.getState();
    if (checking || (!manual && Date.now() - lastAttempt < releaseInterval)) return;
    useUpdateState.setState({ checking: true, failed: false, lastAttempt: Date.now() });
    try {
        const latest = await readLatest();
        useUpdateState.setState(s => ({
            latest, checking: false, installation: latest.tag === s.latest?.tag ? s.installation : undefined,
        }));
        void prepareUpdate();
    } catch {
        // Keep an already discovered update visible if the network goes away.
        useUpdateState.setState({ failed: true, checking: false });
    }
}

// The static file is a hint only. Downloads, version and release notes must
// come from the validated public Release, never from a URL in the hint.
let readingHint = false;
async function checkVersionHint() {
    if (document.hidden || !navigator.onLine || readingHint || useUpdateState.getState().checking) return;
    readingHint = true;
    try {
        // Pages can cache a path for several minutes. Share one URL per UTC
        // minute across users without sending device or project identifiers.
        const response = await publicRequest(versionUrl + "?m=" + Math.floor(Date.now() / minute));
        if (!response.ok) throw Error();
        const tag = (await response.text()).trim();
        if (!versionPattern.test(tag)) throw Error();
        const { latest } = useUpdateState.getState();
        if (newer(tag) && tag !== latest?.tag) {
            await checkLatestRelease(true);
        } else {
            await checkLatestRelease();
        }
    } catch {
        // Maintain the original API schedule if Pages is unavailable.
        await checkLatestRelease();
    } finally {
        readingHint = false;
    }
}

export function useVersionCheck() {
    const [open, setOpen] = useState(false);
    const { latest, checking, failed, installation } = useUpdateState();
    useEffect(() => {
        const refresh = () => { void checkVersionHint(); };
        const reconnect = () => {
            if (document.hidden) return;
            if (useUpdateState.getState().failed || useUpdateState.getState().installation === "failed") void checkLatestRelease(true);
            else refresh();
        };
        if (!document.hidden && navigator.onLine) void checkLatestRelease();
        const timer = window.setInterval(refresh, minute);
        document.addEventListener("visibilitychange", refresh);
        window.addEventListener("focus", refresh);
        window.addEventListener("pageshow", refresh);
        window.addEventListener("online", reconnect);
        return () => {
            clearInterval(timer);
            document.removeEventListener("visibilitychange", refresh);
            window.removeEventListener("focus", refresh);
            window.removeEventListener("pageshow", refresh);
            window.removeEventListener("online", reconnect);
        };
    }, []);
    return { open, setOpen, latest, checking, failed, installation, releases, hasNewVersion: !!latest && newer(latest.tag), checkLatestRelease };
}
