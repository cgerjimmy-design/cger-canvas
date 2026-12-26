// Run with packages/workbench/node_modules/.bin/tsx --tsconfig packages/workbench/tsconfig.json verification/perf-audit.mts
// Offline. One scene consists of text → image → video, a group and two shared references.
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { createMemoryStorage } from "../packages/workbench/tests/helpers/storage.ts";
import { initializeStorage } from "../packages/workbench/src/services/storage/runtime.ts";
initializeStorage(createMemoryStorage());
const { checkGraph } = await import("../packages/workbench/src/lib/agent/personal-runs.ts");
function sample(shots: number) {
    const node = (id: string, type: string, metadata: object) => ({
        id, type, title: id, position: { x: 0, y: 0 }, width: 200, height: 160, metadata,
    });
    const nodes = [node("face","image",{ storageKey:"face" }), node("place","image",{ storageKey:"set" })];
    const connections: { id: string; fromNodeId: string; toNodeId: string }[] = [];
    const link = (fromNodeId:string, toNodeId:string) => connections.push({ id:"e"+connections.length,fromNodeId,toNodeId });
    for (let i=0; i<shots; i++) {
        const groupId = "s"+i;
        nodes.push(node(groupId,"group",{}),node("t"+i,"text",{ groupId, content:"shot "+i }),
                   node("i"+i,"image",{ groupId, prompt:"frame "+i }),node("v"+i,"video",{ groupId, prompt:"pan "+i }));
        for (const ref of ["t"+i, "face", "place"]) link(ref,"i"+i);
        link("i"+i,"v"+i);
    }
    return { nodes,connections,selectedNodeIds:[],viewport:{x:0,y:0,k:1},projectId:"offline",title:"offline" };
}
for (const shots of [10, 30, 125, 500, 1000]) {
    const b = sample(shots);
    const expected=checkGraph(b);
    assert.deepEqual(expected.cycles,[]);
    assert.equal(expected.issues.filter(i=>i.reason==="EMPTY_REFERENCE").length,shots);
    const times=[];
    for (let i=0; i<9; i++) {
        const start=performance.now();
        const result=checkGraph(b);
        times.push(performance.now()-start);
        assert.deepEqual(result,expected);
    }
    times.sort((a,b)=>a-b);
    console.log(JSON.stringify({shots,nodes:b.nodes.length,edges:b.connections.length,median:times[4],max:times[8],
        digest:createHash("sha256").update(JSON.stringify(expected)).digest("hex")}));
}
const b=sample(3);
b.connections.push({id:"group",fromNodeId:"s0",toNodeId:"v2"},{id:"loop",fromNodeId:"v2",toNodeId:"t0"});
assert.deepEqual(checkGraph(b).cycles,["t0"]);
