import {cpSync, existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync} from "node:fs";
import {join, resolve} from "node:path";
import {createHash} from "node:crypto";
const cache=resolve(process.env.CGER_RUNTIME_DIR || "dist/runtime");
const target=process.argv[2];
const sqlite={
 "win32-x64":"e75b8c024a85179d8e0e51203a8b8867916e9a51327ce3953db5f8483cc9a91e",
 "darwin-x64":"682f2d9850acd02e6209a2c1c5f7db19ec8c51ecc761b71a5501df56557c2f11",
 "darwin-arm64":"c6fac315df023cf5efec45a3511e6515c6b0f7461a4a284b1b7a79c7ef8febe7",
};
const copy=(from,to)=>cpSync(from,to,{recursive:true,verbatimSymlinks:true,filter:(name)=>!/[\\/](?:\.bin|\.package-lock\.json|\.cache|\.DS_Store)$/.test(name)});
function runtime(dir,platform) {
 const base=join(cache,platform),dest=join(dir,"runtime",platform);
 const modules=join(base,"node_modules");
 const digest=createHash("sha256").update(readFileSync(join(modules,"better-sqlite3/build/Release/better_sqlite3.node"))).digest("hex");
 if(digest!==sqlite[platform]) throw Error("SQLite runtime mismatch");
 if(JSON.parse(readFileSync(join(modules,"@minimax-ai/code/package.json"))).version!=="0.8.8") throw Error("MiniMax Code package mismatch");
 mkdirSync(dest,{recursive:true});
 for(const file of platform==="win32-x64"?["node.exe","NODE-LICENSE.txt"]:["node","LICENSE"])copy(join(base,file),join(dest,file));
 copy(modules,join(dest,"node_modules"));
}
if(target==="win"){
 const root=resolve("dist/native-win");
 if(existsSync(root))rmSync(root,{force:true,recursive:true});
 copy(join(cache,"electron"),root);
 renameSync(join(root,"electron.exe"),join(root,"CGER-Canvas.exe"));
 const app=join(root,"resources","app");
 rmSync(join(root,"resources","default_app.asar"),{force:true});
 copy("apps/web/windows",app);
 copy("dist/release/CGER-Canvas.html",join(app,"canvas.html"));
 copy("scripts/cger/Canvas.ico",join(app,"Canvas.ico"));
 copy("apps/web/mac/subscriptions.cjs",join(app,"subscriptions.cjs"));
 copy("dist/cger-canvas-mcp.cjs",join(app,"cger-canvas-mcp.cjs"));
 runtime(app,"win32-x64");
}else if(target==="mac"){
 for(const arch of ["darwin-arm64","darwin-x64"])runtime(process.argv[3],arch);
}else throw Error("Expected win or mac");
