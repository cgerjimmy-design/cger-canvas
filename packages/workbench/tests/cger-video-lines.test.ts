import assert from "node:assert/strict";
import test from "node:test";
import { displayModelName, groupVideoLines, mergeCatalog, readCatalog, sameVideoTerms } from "../src/lib/cger-catalog";
import { validateLineMedia } from "../src/lib/canvas/video-line";
import type { ModelGroup } from "@infinite-canvas/shared/channels";

const group: ModelGroup = { id: "test", name: "local", apiKey: "local", models: [] };
const pricing = {
    currency: "CNY", call_disabled: false, groups: [{ status: "ready", specifications: [{
        id: "720p", condition: "true", parameters: { resolution: "720p" },
        prices: [{ meter: "videos", unit: "count", unit_quantity: 1, amount: "1" }],
    }] }],
};
function line(number: number, max: number) {
    return {
        number, code: "count@" + number, unit: "count" as const, pricing,
        canvas: { seconds: [4, 6], resolutions: ["720p"], ratios: ["16:9"], media: { images: 1, audios: 1 } },
        canvas_check: { max_prompt_chars: max, media_cap: 2, fidelity_version: 1 },
        constraints: { audio_requires: ["images"] },
        prompt_rule: { max_chars: max },
    };
}
function product(lines: ReturnType<typeof line>[]) {
    return { id: "example", kind: "video" as const, pricing: { ...pricing, lines } };
}

test("线路键不随排序和下架变化，旧订单保留且停用线路不可用于新生成", () => {
    const a = line(1, 12000), b = line(2, 45000);
    const models = mergeCatalog(group, [product([a, b])], true);
    assert.equal(models.length, 2);
    assert.equal(displayModelName(models[0]), "example · 线路 1 · 按条");
    assert.deepEqual(mergeCatalog(group, [product([b, a])], true), models);
    const changed = mergeCatalog({ ...group, models }, [product([b])], true);
    assert.equal(changed[0].name, models[1].name);
    assert.equal(changed[1].unavailable, true);
    assert.equal(changed[1].name, models[0].name);
    assert.equal(sameVideoTerms(models[0].catalog!, changed[0].catalog!), false);
    assert.throws(() => mergeCatalog(group, [product([])], true));
    assert.throws(() => mergeCatalog(group, [product([a, a])], true));
    assert.throws(() => mergeCatalog(group, [product([{ ...a, prompt_rule: { max_chars: 1 } }])], true));
});

test("仅唯一旧绑定可兼容，变更字数会使原条款失效", () => {
    const previous: ModelGroup = { ...group, models: [{ name: "example", capability: "video", scriptId: "cger-video" }] };
    const models = mergeCatalog(previous, [product([line(1, 12000)])], true);
    assert.equal(models[1].legacyLineName, models[0].name);
    const changed = mergeCatalog({ ...group, models }, [product([line(1, 3000)])], true);
    assert.equal(sameVideoTerms(models[0].catalog!, changed[0].catalog!), false);
    assert.equal(mergeCatalog(previous, [product([line(1, 12000), line(2, 3000)])], true).at(-1)?.legacyLineName, undefined);
});

test("目录按线路版本增量请求，素材按来源组合及精确时长校验", async t => {
    const tag = "a".repeat(64);
    const models = mergeCatalog(group, [product([line(1, 12000)])], true);
    t.mock.method(globalThis, "fetch", async (url: string) => {
        assert.ok(url.endsWith("/models?view=lines&catalog_tag=" + tag));
        return Response.json({ catalog_tag: tag, unchanged: true });
    });
    assert.equal((await readCatalog({ ...group, models }, AbortSignal.timeout(1000), tag)).models, models);
    const route = { ...models[0].catalog!.line!, limits: { rows: [{ field: "audios", label: "音频", max_seconds: 3 }] } };
    const audio = { id: "a", name: "voice", type: "audio/wav", durationMs: 3001 };
    const issues = validateLineMedia(route, [], [], [audio], 4, "16:9", false);
    assert.equal(issues.errors.length, 2);
    assert.equal(validateLineMedia(route, [{ id: "img", name: "ref", type: "image/png" }], [], [{ ...audio, durationMs: 3000 }], 4, "16:9", false).errors.length, 0);
});

test("严格字节上限和本地上传建议分别处理", () => {
    const route = mergeCatalog(group, [product([line(1, 12000)])], true)[0].catalog!.line!;
    const image = { id: "img", name: "ref", type: "image/png", bytes: 30000000 };
    const check = (row: NonNullable<typeof route.limits>["rows"][number], bytes = image.bytes) =>
        validateLineMedia({ ...route, limits: { rows: [row] } }, [{ ...image, bytes }], [], [], 4, "16:9", false);
    const strict = { field: "images", label: "图片", max_bytes: 30000000, exclusive: true };
    assert.equal(check(strict).errors.length, 1);
    assert.equal(check(strict, 29999999).errors.length, 0);
    assert.equal(check({ ...strict, exclusive: false }).errors.length, 0);
    const hint = check({ field: "images", label: "图片", upload_mib: 25, size: "本地图 ≤ 25 MiB" });
    assert.equal(hint.errors.length, 0);
    assert.equal(hint.warnings.length, 1);
});


test("同模型按当前编号连续展示，缩减可用范围不改变固定线路绑定", () => {
    const expensive = { ...line(1, 12000), code: "count@H" };
    const cheap = { ...line(2, 10000), code: "count@A" };
    const third = { ...line(3, 10000), code: "count@C" };
    const prior = mergeCatalog(group, [product([third, cheap, expensive])], true);
    assert.deepEqual(prior.map(x => x.catalog?.line?.code), ["count@H", "count@A", "count@C"]);
    const changed = mergeCatalog({ ...group, models: prior }, [product([{ ...third, number: 1 }])], true);
    assert.equal(displayModelName(changed[0]), "example · 线路 1 · 按条");
    assert.equal(changed[0].name, prior[2].name);
    assert.equal(changed.filter(x => !x.unavailable).length, 1);
    const keys = [{ key: "A", item: prior[2] }, { key: "B", item: changed[0] },
        { key: "A", item: prior[1] }, { key: "A", item: prior[0] }];
    const ordered = groupVideoLines(keys, x => x.item.catalog, x => x.key);
    assert.deepEqual(ordered.map(x => [x.key, x.item.catalog!.line!.number]), [["A",1],["A",2],["A",3],["B",1]]);
});
