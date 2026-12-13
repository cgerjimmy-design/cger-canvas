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
const interval = 6 * 60 * 60 * 1000;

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
    const response = await fetch(network.url(releaseUrl), {
        cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(12000),
    });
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
    latest?: Awaited<ReturnType<typeof readLatest>>;
    checking: boolean;
    failed: boolean;
    lastAttempt: number;
};

// Share a single request across the project list, canvas and settings.
const useUpdateState = create<UpdateState>(() => ({ checking: false, failed: false, lastAttempt: 0 }));

async function checkLatestRelease(manual = false) {
    const { checking, lastAttempt } = useUpdateState.getState();
    if (checking || (!manual && Date.now() - lastAttempt < interval)) return;
    useUpdateState.setState({ checking: true, failed: false, lastAttempt: Date.now() });
    try {
        useUpdateState.setState({ latest: await readLatest(), checking: false });
    } catch {
        // Keep an already discovered update visible if the network goes away.
        useUpdateState.setState({ failed: true, checking: false });
    }
}

export function useVersionCheck() {
    const [open, setOpen] = useState(false);
    const { latest, checking, failed } = useUpdateState();
    useEffect(() => {
        const refresh = () => { if (!document.hidden) void checkLatestRelease(); };
        const reconnect = () => { if (useUpdateState.getState().failed) void checkLatestRelease(true); };
        refresh();
        const timer = window.setInterval(refresh, interval);
        document.addEventListener("visibilitychange", refresh);
        window.addEventListener("online", reconnect);
        return () => {
            clearInterval(timer);
            document.removeEventListener("visibilitychange", refresh);
            window.removeEventListener("online", reconnect);
        };
    }, []);
    return { open, setOpen, latest, checking, failed, releases, hasNewVersion: !!latest && newer(latest.tag), checkLatestRelease };
}
