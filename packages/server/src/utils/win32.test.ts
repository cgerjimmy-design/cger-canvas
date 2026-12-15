import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { StorageError } from "@infinite-canvas/shared/storage-data";
import { FsStorage } from "../storage/fs-storage.js";
import { syncDirectoryBestEffort } from "../storage/records.js";
import {
    buildWin32TaskkillCommand,
    isPathInsideRoot,
    isUnsafeCrossPlatformFilename,
    isWindowsReservedDeviceName,
    normalizeWin32DriveCase,
    renameSyncWithWin32Retry,
    renameWithWin32Retry,
    resolveExecutableForPlatform,
    sanitizeCrossPlatformFilename,
} from "./win32.js";

function errno(code: string): NodeJS.ErrnoException {
    const err = new Error(`Mock ${code}`) as NodeJS.ErrnoException;
    err.code = code;
    return err;
}

test("renameWithWin32Retry recovers from transient Windows NTFS lock errors (EPERM/EACCES/EBUSY)", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "canvas-win32-rename-"));
    try {
        const temp = path.join(dir, "canvas.json.tmp");
        const target = path.join(dir, "canvas.json");
        await writeFile(temp, '{"ok":true}', "utf8");

        const transientCodes = ["EPERM", "EBUSY", "EACCES"];
        let calls = 0;
        await renameWithWin32Retry(temp, target, {
            delaysMs: [1, 1, 1, 1],
            renameFn: async (from, to) => {
                calls += 1;
                if (calls <= transientCodes.length) {
                    throw errno(transientCodes[calls - 1]);
                }
                const { rename } = await import("node:fs/promises");
                await rename(from, to);
            },
        });

        assert.equal(calls, 4);
        assert.equal(await readFile(target, "utf8"), '{"ok":true}');

        // 非锁类错误（如 ENOENT / ENOSPC）绝不盲目重试，立即抛出
        let nonTransientCalls = 0;
        await assert.rejects(
            () =>
                renameWithWin32Retry(temp, target, {
                    delaysMs: [1, 1, 1],
                    renameFn: async () => {
                        nonTransientCalls += 1;
                        throw errno("ENOSPC");
                    },
                }),
            (err: NodeJS.ErrnoException) => err.code === "ENOSPC",
        );
        assert.equal(nonTransientCalls, 1);

        // 超过最大重试次数后原样抛出锁错误
        let exhaustedCalls = 0;
        await assert.rejects(
            () =>
                renameWithWin32Retry(temp, target, {
                    delaysMs: [1, 1],
                    renameFn: async () => {
                        exhaustedCalls += 1;
                        throw errno("EBUSY");
                    },
                }),
            (err: NodeJS.ErrnoException) => err.code === "EBUSY",
        );
        assert.equal(exhaustedCalls, 3);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("renameSyncWithWin32Retry recovers from transient EPERM/EACCES/EBUSY and fails fast on EXDEV", () => {
    let calls = 0;
    renameSyncWithWin32Retry("C:\\ws\\cfg.tmp", "C:\\ws\\cfg.json", {
        delaysMs: [1, 2, 2],
        renameSyncFn: () => {
            calls += 1;
            if (calls === 1) throw errno("EPERM");
            if (calls === 2) throw errno("EACCES");
        },
    });
    assert.equal(calls, 3);

    let exdevCalls = 0;
    assert.throws(
        () =>
            renameSyncWithWin32Retry("C:\\ws\\cfg.tmp", "D:\\ws\\cfg.json", {
                delaysMs: [1, 1],
                renameSyncFn: () => {
                    exdevCalls += 1;
                    throw errno("EXDEV");
                },
            }),
        (err: NodeJS.ErrnoException) => err.code === "EXDEV",
    );
    assert.equal(exdevCalls, 1);
});

test("syncDirectoryBestEffort skips directory fd fsync on win32 without opening directory", async () => {
    const synced = await syncDirectoryBestEffort("C:\\non-existent-win32-dir-never-opened", "win32");
    assert.equal(synced, false);
});

test("isPathInsideRoot enforces Windows cross-drive, UNC, traversal, and drive-letter case boundaries", () => {
    assert.equal(normalizeWin32DriveCase("c:\\Users\\导演\\ws"), "C:\\Users\\导演\\ws");
    assert.equal(normalizeWin32DriveCase("\\\\NAS01\\CanvasShare\\Projects"), "\\\\nas01\\canvasshare\\Projects");

    // 跨盘符必须严密拦截（path.win32.relative('C:\\ws', 'D:\\evil') 返回 'D:\\evil' 而非 '..' 开头）
    assert.equal(isPathInsideRoot("C:\\Users\\导演\\workspace", "D:\\evil\\payload.json", { win32: true }), false);
    assert.equal(isPathInsideRoot("C:\\Users\\导演\\workspace", "D:\\Users\\导演\\workspace\\projects\\p1.json", { win32: true }), false);

    // 盘符大小写不一致（如 CLI 传 c:\... 与 realpath 返回 C:\...）必须合法放行，绝不误杀正常读写
    assert.equal(
        isPathInsideRoot("c:\\Users\\导演\\workspace", "C:\\Users\\导演\\workspace\\projects\\shot-01.json", { win32: true }),
        true,
    );
    // Windows 混用正反斜杠的合法子路径放行
    assert.equal(
        isPathInsideRoot("C:/Users/导演/workspace", "C:\\Users\\导演\\workspace\\assets\\media\\clip.mp4", { win32: true }),
        true,
    );

    // UNC 网络共享盘跨共享拦截 + 同共享大小写容忍
    assert.equal(isPathInsideRoot("\\\\NAS01\\ShareA\\ws", "\\\\NAS01\\ShareB\\ws\\p1.json", { win32: true }), false);
    assert.equal(isPathInsideRoot("\\\\nas01\\sharea\\ws", "\\\\NAS01\\ShareA\\ws\\projects\\p1.json", { win32: true }), true);

    // 目录穿越、同名兄弟前缀目录、根目录自身、空字节全部拦截
    assert.equal(isPathInsideRoot("C:\\ws", "C:\\ws\\..\\secret.json", { win32: true }), false);
    assert.equal(isPathInsideRoot("C:\\ws", "C:\\ws-backup\\projects\\p1.json", { win32: true }), false);
    assert.equal(isPathInsideRoot("C:\\ws", "C:\\ws", { win32: true }), false);
    assert.equal(isPathInsideRoot("C:\\ws", "C:\\ws\\projects\\bad\0name.json", { win32: true }), false);
});

test("Windows reserved device names (including extensions), trailing dot/space, and NFC filename sanitization", async () => {
    for (const reserved of ["CON", "prn", "Aux", "nul", "COM1", "com9", "LPT1", "lpt9", "CON.txt", "NUL.json", "com1.mp4", "lpt9.tar.gz", "COM\u00b9.txt"]) {
        assert.equal(isWindowsReservedDeviceName(reserved), true, `Expected reserved: ${reserved}`);
        assert.equal(isUnsafeCrossPlatformFilename(reserved), true, `Expected unsafe: ${reserved}`);
    }

    for (const safe of ["config.json", "console-log.txt", "auxiliary.mp4", "nullish.json", "com10.mp4", "分镜_镜头01.mp4"]) {
        assert.equal(isWindowsReservedDeviceName(safe), false, `Expected non-reserved: ${safe}`);
        assert.equal(isUnsafeCrossPlatformFilename(safe), false, `Expected safe: ${safe}`);
    }

    // Windows 尾部句号/空格、非法字符 <>:"/\|?* 及控制字符拦截
    for (const unsafe of ["project.", "clip.mp4 ", "a:b.png", "a*b.mp4", "a?b.jpg", 'a"b.txt', "a|b.wav", "dir\\file.mp4", "dir/file.mp4", "bad\nname.png"]) {
        assert.equal(isUnsafeCrossPlatformFilename(unsafe), true, `Expected unsafe filename: ${JSON.stringify(unsafe)}`);
    }

    // NFC 归一化与跨平台安全文件名清洗
    const nfdChinese = "导演成片_镜头1.mp4 ".normalize("NFD");
    const sanitized = sanitizeCrossPlatformFilename(nfdChinese);
    assert.equal(sanitized, "导演成片_镜头1.mp4".normalize("NFC"));
    assert.equal(isUnsafeCrossPlatformFilename(sanitized), false);
    assert.equal(sanitizeCrossPlatformFilename("CON.mp4"), "_CON.mp4");
    assert.equal(sanitizeCrossPlatformFilename("aux."), "_aux");

    // FsStorage 实战校验：projects 集合拒绝 CON / NUL 等设备名，普通集合自动哈希隔离不落盘保留设备名
    const wsDir = await mkdtemp(path.join(os.tmpdir(), "canvas-win32-storage-"));
    const storage = await FsStorage.open(wsDir);
    try {
        assert.throws(
            () => storage.read("projects", "CON"),
            (err: unknown) => err instanceof StorageError && err.code === "STORAGE_INVALID",
        );
        assert.throws(
            () => storage.read("projects", "lpt1"),
            (err: unknown) => err instanceof StorageError && err.code === "STORAGE_INVALID",
        );
        await storage.save("state", "CON.json", { ok: true }, "client-win32");
        const loaded = await storage.read<{ ok: boolean }>("state", "CON.json");
        assert.deepEqual(loaded?.value, { ok: true });
    } finally {
        await storage.close();
        await rm(wsDir, { recursive: true, force: true });
    }
});

test("resolveExecutableForPlatform resolves Windows PATHEXT (.cmd/.bat/.exe) and buildWin32TaskkillCommand sets windowsHide", () => {
    const fakeFs = new Set([
        "C:\\Program Files\\nodejs\\pnpm.cmd",
        "D:\\Tools\\ffmpeg\\bin\\ffmpeg.EXE",
    ]);
    const env = {
        PATH: '"C:\\Program Files\\nodejs";D:\\Tools\\ffmpeg\\bin',
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
    };

    assert.equal(
        resolveExecutableForPlatform("pnpm", {
            platform: "win32",
            env,
            existsSyncFn: (candidate) => fakeFs.has(candidate),
        }),
        "C:\\Program Files\\nodejs\\pnpm.cmd",
    );
    assert.equal(
        resolveExecutableForPlatform("ffmpeg", {
            platform: "win32",
            env,
            existsSyncFn: (candidate) => fakeFs.has(candidate),
        }),
        "D:\\Tools\\ffmpeg\\bin\\ffmpeg.EXE",
    );

    const spec = buildWin32TaskkillCommand(12345, {});
    assert.equal(spec.file, "C:\\Windows\\System32\\taskkill.exe");
    assert.deepEqual(spec.args, ["/PID", "12345", "/T", "/F"]);
    assert.equal(spec.options.windowsHide, true);

    const customRootSpec = buildWin32TaskkillCommand(6789, { SystemRoot: "D:\\WinNT" });
    assert.equal(customRootSpec.file, "D:\\WinNT\\System32\\taskkill.exe");
});
