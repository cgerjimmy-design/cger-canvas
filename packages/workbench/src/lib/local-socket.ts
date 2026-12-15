// 本地服务实时推送与自愈连接底座。
// WebSocket 不占浏览器同源 HTTP/1.1 的 6 连接池；内置双向 JSON ping/pong 心跳、
// 半开假活（zombie socket）超时掐断、休眠时钟跳变检测、指数退避快速重连及唤醒广播。

export type RuntimeWakeReason =
    | "online"
    | "focus"
    | "pageshow"
    | "visibility"
    | "system-resume"
    | "clock-jump"
    | "socket-reconnect"
    | "manual-sync";

export type LocalSocketLike = {
    readyState: number;
    onopen: ((event: unknown) => void) | null;
    onmessage: ((event: { data: unknown }) => void) | null;
    onerror: ((event: unknown) => void) | null;
    onclose: ((event: unknown) => void) | null;
    send: (data: string) => void;
    close: (code?: number, reason?: string) => void;
};

export type LocalSocketOptions = {
    onOpen?: (info: { reconnected: boolean }) => void;
    onReconnect?: () => void;
    heartbeatMs?: number;
    staleMs?: number;
    probeTimeoutMs?: number;
    baseBackoffMs?: number;
    maxBackoffMs?: number;
    clockCheckMs?: number;
    createSocket?: (url: string) => LocalSocketLike;
};

export type LocalSocketSnapshot = {
    activeCount: number;
    connectedCount: number;
    reconnecting: boolean;
    lastWakeAt: number;
    lastReconnectAt: number;
};

const WS_CONNECTING = 0;
const WS_OPEN = 1;

const wakeListeners = new Set<(reason: RuntimeWakeReason) => void>();
const socketWakeHandlers = new Set<(reason: RuntimeWakeReason) => void>();
const statusListeners = new Set<() => void>();

type ActiveSocketMeta = { connected: boolean; hasEverOpened: boolean };
const activeSockets = new Set<ActiveSocketMeta>();

let lastWakeAt = 0;
let lastReconnectAt = 0;
let cachedSnapshot: LocalSocketSnapshot = {
    activeCount: 0,
    connectedCount: 0,
    reconnecting: false,
    lastWakeAt: 0,
    lastReconnectAt: 0,
};

let environmentDetach: (() => void) | null = null;

function unrefTimer(timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval> | undefined) {
    (timer as unknown as { unref?: () => void } | undefined)?.unref?.();
}

function rebuildStatusSnapshot() {
    let connectedCount = 0;
    let reconnecting = false;
    for (const meta of activeSockets) {
        if (meta.connected) connectedCount += 1;
        else if (meta.hasEverOpened) reconnecting = true;
    }
    const next: LocalSocketSnapshot = {
        activeCount: activeSockets.size,
        connectedCount,
        reconnecting,
        lastWakeAt,
        lastReconnectAt,
    };
    if (
        next.activeCount === cachedSnapshot.activeCount &&
        next.connectedCount === cachedSnapshot.connectedCount &&
        next.reconnecting === cachedSnapshot.reconnecting &&
        next.lastWakeAt === cachedSnapshot.lastWakeAt &&
        next.lastReconnectAt === cachedSnapshot.lastReconnectAt
    ) {
        return;
    }
    cachedSnapshot = next;
    for (const listener of statusListeners) {
        try {
            listener();
        } catch (error) {
            console.error("[local-socket] status listener failed", error);
        }
    }
}

export function getLocalSocketSnapshot(): LocalSocketSnapshot {
    return cachedSnapshot;
}

export function subscribeLocalSocketStatus(listener: () => void): () => void {
    statusListeners.add(listener);
    return () => {
        statusListeners.delete(listener);
    };
}

let lastWakeDispatchAt = 0;
let lastWakeReason: RuntimeWakeReason | null = null;

function dispatchWake(reason: RuntimeWakeReason, coalesceMs = 120) {
    const now = Date.now();
    lastWakeAt = now;
    rebuildStatusSnapshot();
    for (const handler of socketWakeHandlers) {
        try {
            handler(reason);
        } catch (error) {
            console.error("[local-socket] socket wake handler failed", error);
        }
    }
    if (reason === lastWakeReason && now - lastWakeDispatchAt < coalesceMs) return;
    lastWakeReason = reason;
    lastWakeDispatchAt = now;
    for (const listener of wakeListeners) {
        try {
            listener(reason);
        } catch (error) {
            console.error("[local-socket] wake listener failed", error);
        }
    }
}

export function notifyRuntimeWake(reason: RuntimeWakeReason = "manual-sync") {
    dispatchWake(reason, reason === "manual-sync" ? 0 : 120);
}

function ensureEnvironmentWatchers() {
    const needed = wakeListeners.size > 0 || socketWakeHandlers.size > 0;
    if (!needed) {
        environmentDetach?.();
        environmentDetach = null;
        return;
    }
    if (environmentDetach || typeof window === "undefined") return;

    const onOnline = () => dispatchWake("online", 60);
    const onFocus = () => dispatchWake("focus", 250);
    const onPageShow = () => dispatchWake("pageshow", 120);
    const onSystemResume = () => dispatchWake("system-resume", 60);
    const onVisibility = () => {
        if (typeof document === "undefined" || document.visibilityState === "visible") {
            dispatchWake("visibility", 200);
        }
    };

    const clockIntervalMs = 5_000;
    let lastClockTick = Date.now();
    const clockTimer = setInterval(() => {
        const now = Date.now();
        const elapsed = now - lastClockTick;
        lastClockTick = now;
        // 系统合盖休眠、进程冻结恢复时墙钟跳变显著超过采样周期
        if (elapsed > clockIntervalMs + 10_000) {
            dispatchWake("clock-jump", 60);
        }
    }, clockIntervalMs);
    unrefTimer(clockTimer);

    window.addEventListener("online", onOnline);
    window.addEventListener("focus", onFocus);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("canvas:system-resume", onSystemResume as EventListener);
    if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", onVisibility);
    }

    environmentDetach = () => {
        clearInterval(clockTimer);
        window.removeEventListener("online", onOnline);
        window.removeEventListener("focus", onFocus);
        window.removeEventListener("pageshow", onPageShow);
        window.removeEventListener("canvas:system-resume", onSystemResume as EventListener);
        if (typeof document !== "undefined") {
            document.removeEventListener("visibilitychange", onVisibility);
        }
    };
}

export function subscribeRuntimeWake(listener: (reason: RuntimeWakeReason) => void): () => void {
    wakeListeners.add(listener);
    ensureEnvironmentWatchers();
    return () => {
        wakeListeners.delete(listener);
        ensureEnvironmentWatchers();
    };
}

function resolveWebSocketUrl(path: string): string {
    if (/^wss?:\/\//i.test(path)) return path;
    const protocol = typeof location !== "undefined" && location.protocol === "https:" ? "wss:" : "ws:";
    const host = typeof location !== "undefined" && location.host ? location.host : "127.0.0.1";
    const normalizedPath = path.startsWith("/") ? path : `/${path}`;
    return `${protocol}//${host}${normalizedPath}`;
}

export function computeReconnectDelayMs(attempt: number, baseMs = 300, maxMs = 8_000, jitterRatio = 0.15): number {
    const safeAttempt = Math.max(0, Math.min(attempt, 10));
    const exponential = Math.min(maxMs, baseMs * 2 ** safeAttempt);
    const jitter = jitterRatio > 0 ? Math.round(exponential * jitterRatio * Math.random()) : 0;
    return Math.max(50, Math.min(maxMs, exponential + jitter));
}

export function openLocalSocket(
    path: string,
    onMessage: (type: string, data: any) => void,
    onClose?: () => void,
    options?: LocalSocketOptions,
) {
    const heartbeatMs = Math.max(1_000, options?.heartbeatMs ?? 15_000);
    const staleMs = Math.max(heartbeatMs * 2, options?.staleMs ?? 40_000);
    const probeTimeoutMs = Math.max(400, options?.probeTimeoutMs ?? 4_000);
    const baseBackoffMs = Math.max(50, options?.baseBackoffMs ?? 300);
    const maxBackoffMs = Math.max(baseBackoffMs, options?.maxBackoffMs ?? 8_000);
    const createSocket =
        options?.createSocket ??
        ((url: string) => new WebSocket(url) as unknown as LocalSocketLike);

    let socket: LocalSocketLike | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    let probeTimer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    let attempt = 0;
    let lastActivityAt = Date.now();
    let activitySeq = 0;
    let notifiedCloseSinceOpen = false;

    const meta: ActiveSocketMeta = { connected: false, hasEverOpened: false };
    activeSockets.add(meta);
    rebuildStatusSnapshot();

    const clearHeartbeat = () => {
        if (heartbeatTimer !== undefined) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = undefined;
        }
        if (probeTimer !== undefined) {
            clearTimeout(probeTimer);
            probeTimer = undefined;
        }
    };

    const clearReconnectTimer = () => {
        if (reconnectTimer !== undefined) {
            clearTimeout(reconnectTimer);
            reconnectTimer = undefined;
        }
    };

    const safeSend = (target: LocalSocketLike | null, payload: unknown) => {
        if (!target || target.readyState !== WS_OPEN) return false;
        try {
            target.send(JSON.stringify(payload));
            return true;
        } catch {
            return false;
        }
    };

    const scheduleReconnect = (immediate = false) => {
        if (closed) return;
        clearReconnectTimer();
        const delayMs = immediate ? 0 : computeReconnectDelayMs(attempt++, baseBackoffMs, maxBackoffMs);
        if (delayMs === 0) {
            connect();
            return;
        }
        reconnectTimer = setTimeout(() => {
            reconnectTimer = undefined;
            connect();
        }, delayMs);
        unrefTimer(reconnectTimer);
    };

    const forceCycleDeadSocket = (target: LocalSocketLike) => {
        if (closed || socket !== target) return;
        clearHeartbeat();
        socket = null;
        if (meta.connected) {
            meta.connected = false;
            rebuildStatusSnapshot();
        }
        target.onopen = null;
        target.onmessage = null;
        target.onerror = null;
        target.onclose = null;
        try {
            target.close(4000, "heartbeat-timeout");
        } catch {
            /* ignore closing dead socket */
        }
        if (!notifiedCloseSinceOpen) {
            notifiedCloseSinceOpen = true;
            onClose?.();
        }
        scheduleReconnect(true);
    };

    const startHeartbeat = (target: LocalSocketLike) => {
        clearHeartbeat();
        heartbeatTimer = setInterval(() => {
            if (closed || socket !== target) return;
            const now = Date.now();
            if (now - lastActivityAt > staleMs) {
                forceCycleDeadSocket(target);
                return;
            }
            safeSend(target, { type: "ping", data: { ts: now } });
        }, heartbeatMs);
        unrefTimer(heartbeatTimer);
    };

    const connect = () => {
        if (closed) return;
        if (socket && (socket.readyState === WS_CONNECTING || socket.readyState === WS_OPEN)) return;
        clearReconnectTimer();
        clearHeartbeat();

        let current: LocalSocketLike;
        try {
            current = createSocket(resolveWebSocketUrl(path));
        } catch {
            if (!notifiedCloseSinceOpen) {
                notifiedCloseSinceOpen = true;
                onClose?.();
            }
            scheduleReconnect(false);
            return;
        }

        socket = current;
        lastActivityAt = Date.now();

        current.onopen = () => {
            if (closed || socket !== current) return;
            const reconnected = meta.hasEverOpened;
            meta.hasEverOpened = true;
            meta.connected = true;
            attempt = 0;
            notifiedCloseSinceOpen = false;
            lastActivityAt = Date.now();
            activitySeq += 1;
            if (reconnected) lastReconnectAt = lastActivityAt;
            rebuildStatusSnapshot();
            startHeartbeat(current);
            options?.onOpen?.({ reconnected });
            if (reconnected) {
                options?.onReconnect?.();
                dispatchWake("socket-reconnect", 60);
            }
        };

        current.onmessage = (event) => {
            if (closed || socket !== current) return;
            lastActivityAt = Date.now();
            activitySeq += 1;
            if (probeTimer !== undefined) {
                clearTimeout(probeTimer);
                probeTimer = undefined;
            }
            if (typeof event?.data !== "string") return;
            let message: { type?: unknown; data?: unknown };
            try {
                message = JSON.parse(event.data) as { type?: unknown; data?: unknown };
            } catch {
                return;
            }
            if (typeof message?.type !== "string") return;
            if (message.type === "ping") {
                const ts = (message.data as { ts?: number } | undefined)?.ts ?? Date.now();
                safeSend(current, { type: "pong", data: { ts } });
                return;
            }
            if (message.type === "pong") {
                return;
            }
            onMessage(message.type, message.data);
        };

        current.onerror = () => {
            /* onclose subsequently handles unified backoff & cleanup */
        };

        current.onclose = () => {
            if (socket !== current) return;
            clearHeartbeat();
            socket = null;
            if (meta.connected) {
                meta.connected = false;
                rebuildStatusSnapshot();
            }
            if (closed) return;
            if (!notifiedCloseSinceOpen) {
                notifiedCloseSinceOpen = true;
                onClose?.();
            }
            scheduleReconnect(false);
        };
    };

    const handleWake = (reason: RuntimeWakeReason) => {
        if (closed || reason === "socket-reconnect") return;
        if (!socket || (socket.readyState !== WS_OPEN && socket.readyState !== WS_CONNECTING)) {
            attempt = 0;
            scheduleReconnect(true);
            return;
        }
        if (socket.readyState === WS_OPEN) {
            const target = socket;
            const probeSentAt = Date.now();
            const seqAtProbe = activitySeq;
            if (!safeSend(target, { type: "ping", data: { ts: probeSentAt, probe: true } })) {
                forceCycleDeadSocket(target);
                return;
            }
            if (probeTimer !== undefined) clearTimeout(probeTimer);
            probeTimer = setTimeout(() => {
                probeTimer = undefined;
                if (closed || socket !== target) return;
                if (activitySeq === seqAtProbe) {
                    forceCycleDeadSocket(target);
                }
            }, probeTimeoutMs);
            unrefTimer(probeTimer);
        }
    };

    socketWakeHandlers.add(handleWake);
    ensureEnvironmentWatchers();
    connect();

    return () => {
        if (closed) return;
        closed = true;
        socketWakeHandlers.delete(handleWake);
        activeSockets.delete(meta);
        rebuildStatusSnapshot();
        ensureEnvironmentWatchers();
        clearReconnectTimer();
        clearHeartbeat();
        const active = socket;
        socket = null;
        if (active) {
            active.onopen = null;
            active.onmessage = null;
            active.onerror = null;
            active.onclose = null;
            try {
                active.close();
            } catch {
                /* ignore close error */
            }
        }
    };
}
