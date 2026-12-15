import { ModelTasks } from "./models/tasks.js";
import { PluginManager } from "./plugins/manager.js";
import { access } from "node:fs/promises";
import path from "node:path";
import { createServer, type Server } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import type { RequestHandler } from "express";
import { FsStorage } from "./storage/fs-storage.js";
import { CanvasSession } from "./canvas/session.js";
import { createCanvasHttpApp, configureHttpServerTimeouts, mountEventSockets } from "./server/http.js";
import { createStaticWeb } from "./server/web.js";
import type { ServerConfig } from "./config.js";

export type WebHost = { middleware: RequestHandler; close: () => Promise<void> };
export type LocalWeb = { directory: string } | { create: (http: Server) => Promise<WebHost> };

async function listenWithFallback(http: Server, requestedPort: number, fallbackCount = 0, allowEphemeralLastResort = false): Promise<number> {
    const candidates: number[] = [];
    if (requestedPort === 0) {
        candidates.push(0);
    } else {
        const maxOffset = Math.max(0, Math.min(fallbackCount, 65535 - requestedPort));
        for (let offset = 0; offset <= maxOffset; offset++) {
            candidates.push(requestedPort + offset);
        }
        if (allowEphemeralLastResort && fallbackCount > 0) candidates.push(0);
    }

    let lastError: unknown;
    for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i];
        try {
            await new Promise<void>((resolve, reject) => {
                const onError = (err: Error) => {
                    http.off("listening", onListening);
                    reject(err);
                };
                const onListening = () => {
                    http.off("error", onError);
                    resolve();
                };
                http.once("error", onError);
                http.once("listening", onListening);
                http.listen(candidate, "127.0.0.1");
            });
            return (http.address() as { port: number }).port;
        } catch (error) {
            lastError = error;
            const code = (error as NodeJS.ErrnoException | null)?.code;
            const hasMore = i < candidates.length - 1;
            if (code === "EADDRINUSE" && hasMore) continue;
            throw error;
        }
    }
    throw lastError ?? new Error("EADDRINUSE");
}

export async function startLocalServer(options: {
    dataDirectory: string;
    web: LocalWeb;
    port: number;
    portFallbackCount?: number;
    allowEphemeralFallback?: boolean;
    skipThirdPartyPlugins?: boolean;
    mcp?: ServerConfig["mcp"];
}) {
    if ("directory" in options.web) await access(path.join(options.web.directory, "index.html"));
    const storage = await FsStorage.open(options.dataDirectory);
    const plugins = new PluginManager(storage, options.skipThirdPartyPlugins);
    let tasks: ModelTasks | undefined;
    const config: ServerConfig = { url: `http://127.0.0.1:${options.port}`, mcp: options.mcp };
    const http = configureHttpServerTimeouts(createServer());
    let web: WebHost | undefined;
    let stopping: Promise<void> | undefined;
    const close = () => stopping ??= (async () => {
        const wasListening = http.listening;
        const closed = wasListening
            ? new Promise<void>((resolve) => http.close(() => resolve()))
            : Promise.resolve();
        if (wasListening) {
            // 先拒绝新连接并关闭空闲 Keep-Alive，给正在传输中的最后一次自动保存请求留出进入 storage 队列的时间窗口
            http.closeIdleConnections?.();
            await Promise.race([closed, delay(1200)]);
        }
        try {
            try {
                await tasks?.close();
            } finally {
                try {
                    await plugins.close();
                } finally {
                    const results = await Promise.allSettled([storage.close(), web?.close()]);
                    for (const result of results) if (result.status === "rejected") throw result.reason;
                }
            }
        } finally {
            if (wasListening) {
                http.closeAllConnections();
                await closed;
            }
        }
    })();
    try {
        tasks = new ModelTasks(storage);
        await tasks.ready;
        const middleware = "directory" in options.web ? createStaticWeb(options.web.directory) : (web = await options.web.create(http)).middleware;
        const session = new CanvasSession();
        http.on("request", createCanvasHttpApp(config, session, { storage, web: middleware, plugins, tasks }));
        mountEventSockets(http, session, storage, tasks);
        const boundPort = await listenWithFallback(http, options.port, options.portFallbackCount ?? 0, options.allowEphemeralFallback === true);
        config.url = `http://127.0.0.1:${boundPort}`;
    } catch (error) {
        try { await close(); } finally { throw error; }
    }
    return { url: config.url, close };
}
