import {cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync} from "node:fs";
import {join, resolve, relative, sep} from "node:path";
import {createHash} from "node:crypto";
const cache=resolve(process.env.CGER_RUNTIME_DIR || "dist/runtime");
const target=process.argv[2];
const sleepBuf=new Int32Array(new SharedArrayBuffer(4));
function renameSyncWithRetry(from,to){
 const delays=[15,30,60,100,140,160];
 for(let i=0;;i++){
  try{renameSync(from,to);return;}
  catch(err){
   if(!["EPERM","EACCES","EBUSY"].includes(err?.code)||i>=delays.length)throw err;
   try{Atomics.wait(sleepBuf,0,0,delays[i]);}catch{}
  }
 }
}
const sqlite={
 "win32-x64":"e75b8c024a85179d8e0e51203a8b8867916e9a51327ce3953db5f8483cc9a91e",
 "darwin-x64":"682f2d9850acd02e6209a2c1c5f7db19ec8c51ecc761b71a5501df56557c2f11",
 "darwin-arm64":"c6fac315df023cf5efec45a3511e6515c6b0f7461a4a284b1b7a79c7ef8febe7",
};
function includeModule(file, platform) {
 const [os]=platform.split("-");
 // We ship prebuilt native libraries. Their build trees are not needed at runtime.
 if (/^better-sqlite3\/(?:deps|src|binding\.gyp)$/.test(file))return false;
 if (/^@mariozechner\/clipboard\/(?:src|Cargo\.toml|build\.rs|exp\.ts|\.yarnrc\.yml)$/.test(file))return false;
 const prefix="@minimax-ai/code/";
 if(!file.startsWith(prefix))return true;
 const path=file.slice(prefix.length);
 // The separate mcode-tools/manifest.json requires every registry file for integrity.
 const bundle=/^embedded\/computer-use\/[^/]+\/([^/]+)$/.exec(path);
 if(bundle)return bundle[1]===platform;
 const native=/^native\/([^/]+)(?:\/prebuilds\/([^/]+))?$/.exec(path);
 if(native)return native[1]===os && (!native[2] || native[2]===platform);
 if(os==="win32" && /\/references\/(?:macos|commands-macos-linux)\.md$/.test(path))return false;
 if(os==="darwin" && (/\/references\/(?:windows|commands-windows-powershell)\.md$/.test(path) || path==="assets/skills/windows-tool-bootstrap"))return false;
 return true;
}
function copy(from,to,platform){
 cpSync(from,to,{recursive:true,verbatimSymlinks:true,filter:name=>{
  if (/[\\/](?:\.bin|\.package-lock\.json|\.cache|\.DS_Store)$/.test(name))return false;
  return !platform || includeModule(relative(from,name).split(sep).join("/"),platform);
 }});
}
function runtime(dir,platform) {
 const base=join(cache,platform),dest=join(dir,"runtime",platform);
 const modules=join(base,"node_modules");
 const digest=createHash("sha256").update(readFileSync(join(modules,"better-sqlite3/build/Release/better_sqlite3.node"))).digest("hex");
 if(digest!==sqlite[platform]) throw Error("SQLite runtime mismatch");
 if(JSON.parse(readFileSync(join(modules,"@minimax-ai/code/package.json"))).version!=="0.8.8") throw Error("MiniMax Code package mismatch");
 mkdirSync(dest,{recursive:true});
 for(const file of platform==="win32-x64"?["node.exe","NODE-LICENSE.txt"]:["node","LICENSE"])copy(join(base,file),join(dest,file));
 const packed=join(dest,"node_modules");
 copy(modules,packed,platform);
 const tools=join(packed,"@minimax-ai/code/embedded/mcode-tools");
 for(const entry of JSON.parse(readFileSync(join(tools,"manifest.json"),"utf8")).resources){
  if(createHash("sha256").update(readFileSync(join(tools,entry.path))).digest("hex")!==entry.sha256)throw Error("Invalid MiniMax tool: "+entry.path);
 }
 if(platform==="win32-x64"){
  const entries=readdirSync(dest,{recursive:true});
  const other=entries.find(f=>/(^|[/\\])(?:darwin(?:-[^/\\]+)?|macos|linux)(?:[/\\.]|$)|\.(?:dylib|so|app)$/i.test(f));
  if(other)throw Error("Non-Windows component: "+other);
 }
}
if(target==="win"){
 const root=resolve("dist/native-win");
 if(existsSync(root))rmSync(root,{force:true,recursive:true});
 copy(join(cache,"electron"),root);
 renameSyncWithRetry(join(root,"electron.exe"),join(root,"CGER-Canvas.exe"));
 const app=join(root,"resources","app");
 rmSync(join(root,"resources","default_app.asar"),{force:true});
 copy("apps/web/windows",app);
 copy("dist/release/CGER-Canvas.html",join(app,"canvas.html"));
 copy("scripts/cger/Canvas.ico",join(app,"Canvas.ico"));
 copy("apps/web/mac/subscriptions.cjs",join(app,"subscriptions.cjs"));
 copy("apps/web/mac/updates.cjs",join(app,"updates.cjs"));
 copy("dist/cger-canvas-mcp.cjs",join(app,"cger-canvas-mcp.cjs"));
 runtime(app,"win32-x64");
}else if(target==="mac"){
 const arch=process.env.CGER_MAC_ARCH || "universal";
 if(!["arm64","x64","universal"].includes(arch))throw Error("Unexpected Mac architecture");
 for(const cpu of arch==="universal"?["arm64","x64"]:[arch])runtime(process.argv[3],"darwin-"+cpu);
}else throw Error("Expected win or mac");
