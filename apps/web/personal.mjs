// Pack Vite's module graph into one offline document. Keep module boundaries:
// startup initializes IndexedDB before the model and UI modules evaluate.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { join, extname } from "node:path";
const root = fileURLToPath(new URL("./dist", import.meta.url));
const get = name => readFileSync(join(root, name), "utf8");
const assets = readdirSync(join(root, "assets"));
const html = get("index.html");
const entry = html.match(/src="\/assets\/([^"]+\.js)"/)[1];
const binary = {};
for (const path of ["logo.svg", ...["agents","icons"].flatMap(d=>readdirSync(join(root,d)).map(f=>d+"/"+f))]) {
    const type = {".svg":"svg+xml",".png":"png",".jpg":"jpeg"}[extname(path)];
    if (type) binary["/"+path] = "data:image/"+type+";base64,"+readFileSync(join(root,path)).toString("base64");
}
const modules = {};
let styles="";
for (const name of assets) {
    if (name.endsWith(".css")) {styles+=get("assets/"+name);continue;}
    if (!name.endsWith(".js")) throw Error("unpacked file "+name);
    let src=get("assets/"+name).replace(/(["'])\.\/([^"'\/\s]+\.js)\1/g,(match,q,id)=>assets.includes(id)?q+"canvas/"+id+q:match);
    if (src.includes("__vite__mapDeps")) throw Error("build with --mode personal first");
    for(const [path,data] of Object.entries(binary)) src=src.replaceAll(path,data);
    modules["canvas/"+name]=src;
}
const payload = gzipSync(JSON.stringify({styles, modules}),{level:9}).toString("base64");
const helper=gzipSync(readFileSync(process.argv[3]),{level:9}).toString("base64");
const loader = `<script type="application/octet-stream" id="mcp-package">${helper}</script>
<script type="application/octet-stream" id="files">${payload}</script>
<script>
(async()=>{
 const root=document.getElementById("root");
 const bytes=Uint8Array.from(atob(document.getElementById("files").textContent),v=>v.charCodeAt(0));
 const stream=new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
 const {styles,modules}=await new Response(stream).json();
 const style=document.createElement('style');style.textContent=styles;document.head.append(style);
 const imports={};
 for(const [name,source] of Object.entries(modules)) imports[name]=URL.createObjectURL(new Blob([source],{type:"text/javascript"}));
 const map=document.createElement("script");map.type="importmap";map.textContent=JSON.stringify({imports});document.head.append(map);
 await import("canvas/${entry}");
})().catch(e=>{console.error(e);document.getElementById("root").textContent="无法启动。请用新版 Chrome 或 Edge 打开，并允许浏览器保存本地数据。";});
</script>`;
const voice = await (await import("../../scripts/cger/voice.mjs")).voiceAssets();
const notices = ["MRX-LICENSE.txt","DRAFT-LICENSE.txt","EDIT-NOTICES.txt"].map(name=>readFileSync(new URL("../../scripts/cger/"+name,import.meta.url),"utf8")).join("\n");
const license = notices+"\n\n"+ readFileSync(new URL("../../LICENSE",import.meta.url),"utf8")+"\n"+get("icons/LICENSE-lobe-icons.txt");
const output=html.replace(/<script [^>]*src="[^"]+"[^>]*><\/script>/g,"").replace(/<link [^>]*href="\/assets\/[^"]+"[^>]*>/g,"").replaceAll('/logo.svg',binary['/logo.svg']).replace("</body>",()=>voice+loader+"\n<!--\n"+license+"\n-->\n</body>");
writeFileSync(process.argv[2],output);
console.log("Packaged",Object.keys(modules).length,"modules,",output.length,"bytes");
