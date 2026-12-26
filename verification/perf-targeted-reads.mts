// 在仓库根目录运行，参数为节点数、布局（row 或 grid）、重复次数。
// packages/workbench/node_modules/.bin/tsx --tsconfig packages/workbench/tsconfig.json verification/perf-targeted-reads.mts 10000 grid 160
// 同一个合成项目，每轮读不同的 12 项，含查询、节点详情与连线。前 5 轮用于预热。
// 计时含输入解析、分发及结果大小检查。不含桌面端通信、保存或模型等待。
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { catalog } from "../packages/shared/src/canvas/tools/personal.ts";
import { initializeStorage } from "../packages/workbench/src/services/storage/runtime.ts";
import { createMemoryCollection, createMemoryStorage } from "../packages/workbench/tests/helpers/storage.ts";

const [nodeCount = "2000", layout = "grid", repeats = "9"] = process.argv.slice(2);
const count = Number(nodeCount);
const rounds = Number(repeats);
assert(Number.isSafeInteger(count) && count >= 100 && Number.isSafeInteger(rounds) && rounds > 0);
assert(layout === "row" || layout === "grid");

initializeStorage(createMemoryStorage());
const require = createRequire(new URL("../packages/workbench/package.json", import.meta.url));
const journal = createMemoryCollection();
require("localforage").createInstance = () => ({
    getItem: async (key: string) => structuredClone(await journal.getItem(key)),
    removeItem: journal.removeItem,
    setItem: async (key: string, entry: { receipt: { status: string } }) => {
        await journal.setItem(key, entry);
    },
});

const { CanvasSession } = await import("../packages/workbench/src/lib/canvas/canvas-session.ts");
const { createCanvasStore, useCanvasStore } = await import("../packages/workbench/src/stores/canvas/use-canvas-store.ts");
const { useAgentStore } = await import("../packages/workbench/src/stores/use-agent-store.ts");
const { dispatch } = await import("../packages/workbench/src/lib/agent/personal-canvas.ts");

const columns = layout === "row" ? Math.max(count, 1) : 100;
const node = (id: string, x: number, y: number) => ({
    id, type: "text", title: "t", position: { x, y }, width: 300, height: 200,
});
const nodes = Array.from({ length: count }, (_, i) => ({
    ...node(String(i), i % columns * 340, Math.floor(i / columns) * 240), metadata: {},
}));
const projects = createMemoryCollection();
const store = createCanvasStore(projects, createMemoryCollection());
await store.getState().load();
const projectId = store.getState().importProject({ nodes, connections: nodes.slice(1).map((n,i)=>({id:"c"+i, fromNodeId:String(i), toNodeId:n.id})) });
await store.getState().flush(projectId);
const session = new CanvasSession({ project: store.getState().openProject(projectId)!, store: store.getState() });
useAgentStore.setState({ canvasContext: { session, signal: session.signal } });
const call = async (name: string, input: object) => {
    const args = catalog[name].schema.parse(["canvas_command_get", "canvas_project_create"].includes(name) ? input : { projectId, ...input });
    const response = await dispatch(name, args, { read: assert.fail }, () => {}, () => {});
    return response.result;
};


const samples: number[] = [];
for(let i=0; i<rounds+5; i++) {
 const idx=(137+i*53)%(count-20)+1;
 const reads=Array.from({length:12},(_,j)=>j%3===2?{kind:'edges',nodeId:String(idx+j)}:{kind:j%3?'nodes':'query',ids:[String(idx+j)]});
 const t=performance.now();
 const {results}=await call('canvas_read_batch',{reads});
 samples.push(performance.now()-t);
 assert.equal(results.length,12);
 for(const [j,r] of results.entries()){
   if(j%3===2)assert.equal(r.total,2);
   else {
     assert.equal(r.nodes[0].id,String(idx+j));
     if(j%3===0)assert.equal(r.connections.length,2)
   }
 }
}
const sorted=samples.slice(5).sort((a,b)=>a-b);
console.log(JSON.stringify({count,rounds,cold:samples[0],median:(sorted[Math.floor((rounds-1)/2)]+sorted[Math.floor(rounds/2)])/2,p95:sorted[Math.ceil(rounds*.95)-1],samples}));
await session.close();
