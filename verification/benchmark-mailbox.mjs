// node verification/benchmark-mailbox.mjs [rounds=15] [--base]
// Local Node simulation of the Windows file bridge and the packaged stdio SDK.
// --base models the old 260 ms idle loop. No browser, platform UI, or real project.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const rounds = Number(process.argv[2] ?? 15);
assert(Number.isSafeInteger(rounds) && rounds > 0);
const baseline = process.argv.includes("--base");
const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "cger-mailbox-")));
const box = join(root, "CGER-Canvas-MCP");
const bundle = fileURLToPath(new URL("../dist/cger-canvas-mcp.cjs", import.meta.url));
const { HOME, USERPROFILE } = process.env;
process.env.HOME = process.env.USERPROFILE = root;
const require = createRequire(import.meta.url);
const instance = randomUUID();
const request = id => join(box, "q-" + id + ".json");
const result = id => join(box, "r-" + id + ".json");
const originalWatch = fs.watch;
const timeout = setTimeout(() => { throw Error("Mailbox test exceeded its time limit"); }, 60000);
let child, files;
function bridge() {
    return require("../apps/web/windows/files.cjs").createFiles(root, assert.fail, assert.fail);
}
function ready(owner = instance) {
    files.link({ op: "ready", instance: owner });
}
function poll() {
    return files.link({ op: "poll", instance, wait: true });
}
async function bridgeChecks() {
    const a = randomUUID(), b = randomUUID();
    fs.writeFileSync(request(a), "a");
    fs.writeFileSync(request(b), "b");
    const first = await poll(), second = await poll();
    assert.deepEqual(new Set([first.id, second.id]), new Set([a, b]));
    assert.equal(await files.link({ op: "poll", instance }), false);
    assert.throws(() => files.link({ op: "result", instance, id: "../invalid", text: "" }));
    if (baseline) return;

    assert.deepEqual(await poll(), { idle: true });
    const waiting = poll();
    assert.throws(poll);
    fs.writeFileSync(request(a), "a");
    assert.deepEqual(await waiting, { id: a, text: "a" });
    for (const fault of ["throw", "error"]) {
        fs.watch = (...args) => {
            if (fault === "throw") throw Error("watch unavailable");
            const watcher = originalWatch(...args);
            setImmediate(() => watcher.emit("error", Error("watch failed")));
            return watcher;
        };
        const pending = poll();
        fs.watch = originalWatch;
        await delay(10);
        fs.writeFileSync(request(b), "b");
        assert.deepEqual(await pending, { id: b, text: "b" });
    }
    const pending = poll();
    files.link({ op: "disconnect", instance });
    assert.deepEqual(await pending, { idle: true });
    assert.throws(poll);
    ready();
    const next = bridge(), owner = randomUUID();
    const old = poll();
    next.link({ op: "ready", instance: owner });
    fs.writeFileSync(request(a), "new owner");
    await assert.rejects(old);
    assert.throws(() => files.link({ op: "result", instance, id: a, text: "" }));
    assert.deepEqual(await next.link({ op: "poll", instance: owner, wait: true }), { id: a, text: "new owner" });
    next.dispose();
    ready();
}

async function connect(fault) {
    const args = fault ? ["--require", join(root, "fault.cjs")] : [];
    const env = { HOME: root, USERPROFILE: root, SystemRoot: process.env.SystemRoot, FAULT: fault };
    child = spawn(process.execPath, [...args, bundle, "--dir", box], { env, stdio: ["pipe", "pipe", "inherit"] });
    const responses = new Map();
    const reader = createInterface({ input: child.stdout });
    reader.on("line", line => {
        const message = JSON.parse(line);
        if (message.result?.isError && !/返回身份不匹配|未收到回执/.test(message.result.content[0].text))
            throw Error(message.result.content[0].text);
        assert(responses.has(message.id));
        responses.get(message.id)(message);
        responses.delete(message.id);
    });
    let id = 0;
    function send(method, params, notify = false) {
        const request = { jsonrpc: "2.0", method, params, ...(notify ? {} : { id: ++id }) };
        child.stdin.write(JSON.stringify(request) + "\n");
        if (!notify) return new Promise(resolve => responses.set(id, resolve));
    }
    const init = await send("initialize", {
        protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "mailbox-bench", version: "1" },
    });
    assert(init.result);
    send("notifications/initialized", {}, true);
    return () => send("tools/call", { name: "canvas_capabilities", arguments: {} });
}

async function take() {
    for (;;) {
        const item = await poll();
        if (item && !item.idle) {
            const req = JSON.parse(item.text);
            assert.equal(req.instance, instance);
            assert.equal(req.id, item.id);
            assert.equal(req.name, "canvas_capabilities");
            return req;
        }
        if (!item) await delay(260);
    }
}

function reply(req, changes = {}) {
    const text = JSON.stringify({ id: req.id, instance, result: { transport: "stdio" }, ...changes });
    files.link({ op: "result", instance, id: req.id, text });
}
async function stop() {
    const closing = new Promise(resolve => child.once("close", resolve));
    child.kill();
    await closing;
    child = undefined;
}

async function sdkChecks() {
    const call = await connect();
    const times = [];
    for (let i = 0; i <= rounds; i++) {
        const pending = take();
        await delay(2);
        const begin = performance.now();
        const response = call();
        reply(await pending);
        assert.equal((await response).result.structuredContent.transport, "stdio");
        if (i) times.push(performance.now() - begin);
    }
    const burst = [call(), call(), call()];
    const requests = [await take(), await take(), await take()];
    assert.equal(new Set(requests.map(r => r.id)).size, 3);
    for (const req of requests.reverse()) reply(req, { result: { transport: "stdio", tag: req.id } });
    const returned = (await Promise.all(burst)).map(r => r.result.structuredContent.tag);
    assert.deepEqual(new Set(returned), new Set(requests.map(r => r.id)));

    const empty = call(), req = await take();
    fs.writeFileSync(result(req.id), "");
    await delay(20);
    reply(req);
    assert.equal((await empty).result.structuredContent.transport, "stdio");
    for (const key of ["id", "instance"]) {
        const wrong = call();
        reply(await take(), { [key]: randomUUID() });
        const response = (await wrong).result;
        assert(response.isError);
        assert.match(response.content[0].text, /返回身份不匹配/);
    }
    await stop();
    for (const fault of ["throw", "error", "timeout"]) {
        const send = await connect(fault);
        const response = send(), pending = await take();
        if (fault !== "timeout") reply(pending);
        const answer = (await response).result;
        if (fault === "timeout") {
            assert(answer.isError);
            assert.match(answer.content[0].text, /未收到回执/);
        } else assert.equal(answer.structuredContent.transport, "stdio");
        assert(!fs.existsSync(request(pending.id)) && !fs.existsSync(result(pending.id)));
        await stop();
    }
    times.sort((a, b) => a - b);
    console.log({ baseline, rounds, medianMs: times[Math.floor(rounds / 2)], checks: "passed" });
}

try {
    assert.equal(homedir(), root);
    // Match the SDK private directory contract when simulating Windows on POSIX.
    fs.mkdirSync(box, { mode: 0o700 });
    for (const name of ["inbox", "outbox"]) fs.mkdirSync(join(box, name), { mode: 0o700 });
    files = bridge();
    ready();
    await bridgeChecks();
    // Inject watcher failures or advance only the synthetic subprocess clock to test expiry.
    fs.writeFileSync(join(root, "fault.cjs"), `
        const fs = require("node:fs");
        if (process.env.FAULT === "throw") fs.watch = () => { throw Error("watch unavailable"); };
        if (process.env.FAULT === "error") {
            const watch = fs.watch;
            fs.watch = (...args) => {
                const watcher = watch(...args);
                setImmediate(() => watcher.emit("error", Error("watch failed")));
                return watcher;
            };
        }
        if (process.env.FAULT === "timeout") {
            const now = Date.now, start = now();
            Date.now = () => now() + (now() - start > 1000 ? 41000 : 0);
        }
    `);
    await sdkChecks();
} finally {
    clearTimeout(timeout);
    child?.kill();
    fs.watch = originalWatch;
    files?.dispose();
    if (HOME === undefined) delete process.env.HOME;
    else process.env.HOME = HOME;
    if (USERPROFILE === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = USERPROFILE;
    fs.rmSync(root, { recursive: true, force: true });
}
