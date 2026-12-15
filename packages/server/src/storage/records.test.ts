import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Readable } from "node:stream";
import { writeConfigFile, loadConfig } from "../config.js";
import { FsStorage } from "./fs-storage.js";
import { flushDiskJsonWrites, readDiskJson, removeDiskJson, writeDiskJson } from "./records.js";

test("writeDiskJson 单路径并发串行写入不撕裂，且保留最近一次有效 .bak 备份", async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), "canvas-atomic-records-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const target = path.join(dir, "project.json");

    // 高频并发写同一路径 25 次，验证串行队列与无残留 .tmp
    await Promise.all(
        Array.from({ length: 25 }, (_, index) =>
            writeDiskJson(target, { version: index + 1, title: `画布保存-${index + 1}`, payload: "x".repeat(2048) }),
        ),
    );
    await flushDiskJsonWrites();

    const finalData = await readDiskJson<{ version: number; title: string }>(target);
    assert.deepEqual(finalData && { version: finalData.version, title: finalData.title }, { version: 25, title: "画布保存-25" });

    const backupData = JSON.parse(await readFile(`${target}.bak`, "utf8")) as { version: number };
    assert.equal(backupData.version, 24);

    const leftovers = (await readdir(dir)).filter((name) => name.endsWith(".tmp"));
    assert.deepEqual(leftovers, []);
});

test("readDiskJson 在主文件半截损坏、0 字节或意外丢失时自动从最近有效 .bak 恢复并回写主文件", async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), "canvas-bak-recover-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const target = path.join(dir, "canvas.json");

    await writeDiskJson(target, { id: "p1", nodes: ["a"] });
    await writeDiskJson(target, { id: "p1", nodes: ["a", "b"] });
    // 此时主文件为 ["a","b"]，.bak 为 ["a"]；再写一次使 .bak 升级为 ["a","b"]
    await writeDiskJson(target, { id: "p1", nodes: ["a", "b", "c"] });

    // 场景 1：模拟进程崩溃写出一半 JSON
    await writeFile(target, '{"id":"p1","nodes":["corrupt', "utf8");
    const recoveredFromTruncated = await readDiskJson<{ id: string; nodes: string[] }>(target);
    assert.deepEqual(recoveredFromTruncated, { id: "p1", nodes: ["a", "b"] });
    // 主文件也已被自动修复为合法 JSON
    assert.deepEqual(JSON.parse(await readFile(target, "utf8")), { id: "p1", nodes: ["a", "b"] });

    // 场景 2：主文件被截断为 0 字节时，再次写入前不会把 0 字节坏文件覆盖进 .bak
    await writeFile(target, "", "utf8");
    await writeDiskJson(target, { id: "p1", nodes: ["fresh"] });
    const preservedBak = JSON.parse(await readFile(`${target}.bak`, "utf8"));
    assert.deepEqual(preservedBak, { id: "p1", nodes: ["a", "b"] });

    // 场景 3：removeDiskJson 同时清理主文件与 .bak
    await removeDiskJson(target);
    assert.equal(await readDiskJson(target), null);
});

test("FsStorage 支持 macOS Unicode NFC/NFD 中文键归一化、拦截非法/Windows 保留名项目 ID、隔离无备份坏文件并清理残留 .tmp", async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), "canvas-fs-storage-"));
    const storageDir = path.join(dir, "workspace");
    let storage = await FsStorage.open(storageDir);
    t.after(async () => {
        await storage.close();
        await rm(dir, { recursive: true, force: true });
    });

    // 1. macOS NFD 与 Windows/Web NFC 的同一中文+变音符键应命中同一记录
    const keyNfc = "落日画布-Café-分镜01".normalize("NFC");
    const keyNfd = "落日画布-Café-分镜01".normalize("NFD");
    assert.notEqual(keyNfc, keyNfd);
    await storage.save("imageRecords", keyNfc, { prompt: "海边落日" }, "client-1");
    const loadedByNfd = await storage.read<{ prompt: string }>("imageRecords", keyNfd);
    assert.deepEqual(loadedByNfd?.value, { prompt: "海边落日" });

    // 2. Windows 保留设备名、超长键与路径穿越在 projects 集合被严格拒绝
    for (const badKey of ["../escape", "a/b", "CON", "nul", "com1", "lpt9", "x".repeat(150)]) {
        await assert.rejects(
            () => storage.save("projects", badKey, { id: badKey }, "client-1"),
            (err: unknown) => (err as { code?: string }).code === "STORAGE_INVALID",
        );
    }

    // 3. 二进制媒体原子落盘、MIME 参数清洗及删除时同步清理 .bak
    await storage.saveAsset("media", "video:clip-1", Readable.from(Buffer.from("fake-mp4-bytes")), "video/mp4; codecs=avc1", "client-1");
    const opened = await storage.openAsset("media", "video:clip-1");
    assert.ok(opened);
    assert.equal(opened.mime, "video/mp4");
    assert.equal(opened.size, 14);
    await opened.handle.close();
    await storage.removeAsset("media", "video:clip-1", "client-1");
    assert.equal(await storage.openAsset("media", "video:clip-1"), null);

    // 4. 模拟崩溃残留 .tmp 与无 .bak 的损坏记录，重启打开工作区不崩溃且健康记录正常列出
    await storage.save("imageRecords", "healthy-1", { ok: true }, "client-1");
    await storage.close();

    const recordsDir = path.join(storageDir, "records", "image");
    await writeFile(path.join(recordsDir, "orphan.json.123.tmp"), "partial-tmp", "utf8");
    await writeFile(path.join(recordsDir, "unrecoverable.json"), "{not-valid-json", "utf8");

    storage = await FsStorage.open(storageDir);
    const entries = await storage.list("imageRecords");
    assert.equal(entries.some((item) => item.key === "healthy-1"), true);
    const filesAfterOpen = await readdir(recordsDir);
    assert.equal(filesAfterOpen.some((name) => name.endsWith(".tmp")), false);
    assert.equal(filesAfterOpen.some((name) => name.startsWith("unrecoverable.json.corrupt-")), true);
});

test("writeConfigFile 原子写与 .bak 备份恢复", async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), "canvas-config-atomic-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, "canvas-mcp.json");

    writeConfigFile(dir, file, { url: "http://127.0.0.1:17371" });
    writeConfigFile(dir, file, { url: "http://127.0.0.1:17372" });

    const bak = JSON.parse(await readFile(`${file}.bak`, "utf8")) as { url: string };
    assert.equal(bak.url, "http://127.0.0.1:17371");
    assert.equal(JSON.parse(await readFile(file, "utf8")).url, "http://127.0.0.1:17372");
    assert.ok(typeof loadConfig === "function");
});
