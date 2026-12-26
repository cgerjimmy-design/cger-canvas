import assert from "node:assert/strict";
import { test } from "node:test";
import { bindReservation, restoreReservation, getReservation, invalidateReservation, unlinkReservation, verifyReservation } from "../src/components/canvas/shots/production-cost-reservation";
import { listBatches, reserveBatch, serverQuote } from "../src/components/canvas/shots/production-cost-server";

const key = "synthetic-key";
const spec = { model: "happywan-01", seconds: 5, resolution: "720p", ratio: "16:9", images: 0, videos: 0, audios: 0, audio: true };
const item = { spec, index: 0, units: 601 };
const server_time = 1700000000;
const available_units = 9000;
const batch = {
    id: "budget_test", request_id: "request_123456789", state: "active", total_units: 601,
    remaining_units: 601, expires: server_time + 1800, items: [{ ...item, token: "test-token", job: null }],
};
const invalid = /CGER_RESERVATION_INVALID/;

test("budget replies must preserve each item and the exact integer total", async t => {
    const signal = new AbortController().signal;
    let data: unknown = { quote: "signed", total_units: 601, items: [item], expires: server_time + 120, server_time, available_units };
    const requests: Record<string, unknown>[] = [];
    t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
        assert.match(url, /\/v1\/video-budgets$/);
        assert.equal(options.redirect, "error");
        requests.push(JSON.parse(String(options.body)));
        return Response.json(data);
    });
    const quote = await serverQuote(key, [spec], signal);
    data = { ...batch, server_time, available_units };
    await reserveBatch(key, quote, batch.request_id, signal);
    assert.deepEqual(requests, [
        { action: "quote", items: [spec] },
        { action: "reserve", items: [spec], quote: "signed", request_id: batch.request_id },
    ]);
    data = { ...batch, server_time, available_units, total_units: 602 };
    await assert.rejects(reserveBatch(key, quote, batch.request_id, signal));
    data = { ...batch, server_time, available_units, items: [{ ...batch.items[0], spec: { ...spec, seconds: 6 } }] };
    await assert.rejects(reserveBatch(key, quote, batch.request_id, signal));
    data = { budgets: [{ ...batch, remaining_units: 600 }], server_time, available_units };
    await assert.rejects(listBatches(key, signal));
});

test("a linked item never silently falls back to ordinary billing", async t => {
    const entries = new Map<string, string>();
    const prior = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: {
            get length() { return entries.size; },
            getItem: (name: string) => entries.get(name) ?? null,
            setItem: (name: string, value: string) => entries.set(name, value),
            key: (i: number) => [...entries.keys()][i],
            removeItem: (name: string) => entries.delete(name),
        },
    });
    t.after(() => {
        unlinkReservation("p", "n");
        if (prior) Object.defineProperty(globalThis, "localStorage", prior);
        else Reflect.deleteProperty(globalThis, "localStorage");
    });
    const value = { reservationId: batch.id, token: batch.items[0].token, amountMilli: 601, expiresAt: Date.now() + 30000, spec };
    bindReservation("p", "n", key, value);
    assert.equal(getReservation("other", "n", key), undefined);
    assert.throws(() => getReservation("p", "n", "other"), invalid);
    assert.throws(() => bindReservation("p", "other", key, value), invalid);
    assert.doesNotMatch(JSON.stringify([...entries]), /test-token|synthetic-key/);
    let current: typeof batch | { state: string; remaining_units: number; items: {job:string}[] } = batch;
    t.mock.method(globalThis, "fetch", async () => Response.json({ budgets: [current], server_time, available_units }));
    const verify = () => verifyReservation("p", "n", key, value.token, new AbortController().signal);
    await verify();
    current = { ...batch, state: "released", remaining_units: 0 };
    await assert.rejects(verify(), invalid);
    assert.throws(() => getReservation("p", "n", key), invalid);
    bindReservation("p", "n", key, value);
    invalidateReservation("p", "n", value.token);
    assert.throws(() => getReservation("p", "n", key), invalid);
    assert.throws(() => bindReservation("p", "n", key, value), invalid);
    const restore = (account = key) => restoreReservation("p", "n", account, value, new AbortController().signal, () => true);
    await assert.rejects(restore(), invalid);
    current = { ...batch, state: "consumed", remaining_units: 0, items: [{ ...batch.items[0], job: "job_test" }] };
    await assert.rejects(restore(), invalid);
    current = batch;
    await assert.rejects(restore("wrong-key"), invalid);
    await restore();
    assert.equal(getReservation("p", "n", key)?.token, value.token);
    unlinkReservation("p", "n");
    assert.equal(getReservation("p", "n", key), undefined);
    assert.throws(() => bindReservation("p", "n", key, { ...value, expiresAt: Date.now() }), invalid);
});
