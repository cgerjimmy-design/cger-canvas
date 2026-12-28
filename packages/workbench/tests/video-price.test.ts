import assert from "node:assert/strict";
import test from "node:test";
import { videoTotal, priceYuan, summarizeVideo } from "../src/lib/canvas/video-price";
import { quote } from "../src/components/canvas/shots/production-cost-data";
import { validExtendedDuration } from "@infinite-canvas/shared/cger-duration";

test("Duration totals override any sample, including the transition to a fixed ceiling", () => {
    const rates = Object.fromEntries(Array.from({length:44}, (_,i) => [i+2, Math.min((i+2)*150,3720)]));
    const pricing = {
        currency:"CNY", call_disabled:false,
        groups:[{status:"ready", specifications:[{condition:"true", parameters:{resolution:"480p"},
            prices:[{meter:"videos", unit:"count", unit_quantity:1, amount:"1.50"}]}]}],
        duration_units:{"480p":rates},
        video_reference_units:{"480p":{"10": 3000}},
        rate_bands:{"480p":[{first:2,last:24,units:150,unit:"second" as const},{first:25,last:45,units:3720,unit:"count" as const}]},
    };
    assert.equal(summarizeVideo(pricing).bucket,1);
    assert.ok(summarizeVideo(pricing).fee.includes("0.15/秒"));
    for (let n=2;n<=45;n++) {
        assert.equal(quote(pricing,"480P",n,false)?.amount,Math.min(n*150,3720));
        assert.equal(videoTotal(pricing,"480p",n,false)?.amount,Math.min(n*150,3720));
    }
    assert.equal(quote(pricing,"480p",10,true)?.amount,3000);
    assert.equal(quote(pricing,"480p",45,true),null);
    assert.equal(quote(pricing,"480p",46,false),null);
    assert.equal(quote(pricing,"720p",5,false),null);
    assert.equal(quote({...pricing,call_disabled:true},"480p",5,false),null);
    assert.equal(priceYuan(312),"¥0.312");
    assert.equal(priceYuan(3600),"¥3.60");
    assert.ok(validExtendedDuration("happywan-q",45));
    assert.ok(validExtendedDuration("muse-video-60s",60));
    assert.ok(!validExtendedDuration("happywan-q",46));
    assert.ok(!validExtendedDuration("unknown",45));
});
