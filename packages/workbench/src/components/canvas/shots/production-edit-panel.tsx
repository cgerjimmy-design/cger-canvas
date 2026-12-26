import { useMemo, useState } from "react";
import { nanoid } from "nanoid";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { proposalSchema } from "@infinite-canvas/shared/canvas/tools/personal";
import { decideDraft, editMessages, editValue, storeDraft, type Draft, type Edit } from "./production-edits";
import { productionRows } from "./production-data";

type Props = {
    session:CanvasSession; rows:ReturnType<typeof productionRows>["rows"]; selected:string[];
    draft:Draft|null; reload:()=>void; back:()=>void;
};
export function EditPanel({session,rows,selected,draft,reload,back}:Props){
    const [field,setField]=useState<"video"|"image"|"text"|"title">("video");
    const [find,setFind]=useState("");
    const [replace,setReplace]=useState("");
    const [paste,setPaste]=useState("");
    const [busy,wait]=useState(false);
    const [status,say]=useState("");
    const [rev,setRev]=useState<number>();
    const [skip,setSkip]=useState(new Set<number>());
    const [undo,setUndo]=useState<number>();
    const snapshot=session.getSnapshot();
    const targets=useMemo(()=>{
        const picked=new Set(selected);
        const nodes=rows.filter(r=>picked.has(r.video.id)).flatMap(r=>{
            const node=field==="image"?r.image:field==="text"?r.text:r.video;
            return node?[node]:[];
        });
        return [...new Map(nodes.map(n=>[n.id,n])).values()];
    },[field,rows,selected]);
    const byId=new Map(snapshot.nodes.map(n=>[n.id,n]));
    const kind:Edit["field"]=field==="title"?"title":field==="text"?"content":"prompt";
    const run=async(fn:()=>Promise<void>)=>{
        if(busy)return;
        wait(true); say("");
        try{await fn();}
        catch(e){say(editMessages[e instanceof Error?e.message:""]??"操作没有完成。请核对输入格式或本机存储后再试。");}
        finally{wait(false);}
    };
    const stage=(edits:Edit[])=>run(async()=>{
        if(!edits.length){say("没有找到可替换的内容。");return;}
        await storeDraft(session,edits,nanoid(),"本机");
        setSkip(new Set());setRev(undefined);setPaste("");reload();
    });
    const changeSet=()=>targets.flatMap(n=>{
        const before=editValue(n,kind);
        const after=find?before.split(find).join(replace):before;
        return before===after?[]:[{id:n.id,field:kind,before,after}];
    });
    const chosen=draft?.changes.filter((_,i)=>!skip.has(i))??[];
    const ready=rev===snapshot.revision;
    return <div className="pc-edit">
        <div className="pc-lead"><div><b>批量改稿</b><p>一次修改多镜文字或提示词。预览和应用都不会生成素材。</p></div>
        <button onClick={back}>返回选镜</button></div>
        {status&&<div className="pc-note" role="status">{status}</div>}
        {undo!==undefined && !draft && <button disabled={busy||snapshot.revision!==undo||!snapshot.canUndo} onClick={()=>void run(async()=>{
            if(undo!==session.getSnapshot().revision || session.hasActivePreview())throw Error("STALE_VIEW");
            session.undo({kind:"ui"}); setUndo(undefined);
            try{await session.flush();say("这一批改动已撤销。");}catch{throw Error("SAVE_FAILED");}
        })}>撤销本次改稿</button>}
        {draft?<div>
            <div className="pc-line"><span className="pc-tag">{draft.source} 草稿</span><span>勾选 {chosen.length} / {draft.changes.length} 项</span>
            <button disabled={busy} onClick={()=>{if(window.confirm("放弃当前草稿？画布内容保持原样。")) void run(async()=>{await decideDraft(session,draft,[],snapshot.revision); setSkip(new Set());setRev(undefined);reload();say("草稿已放弃。");});}}>放弃草稿</button></div>
            <div className="pc-changes">
            {draft.changes.map((c,i)=>{
                const n=byId.get(c.id), changed=!n||editValue(n,c.field)!==c.before;
                return <article key={i}><label><input type="checkbox" checked={!skip.has(i)} disabled={busy}
                    onChange={()=>{const copy=new Set(skip); if(!copy.delete(i))copy.add(i);setSkip(copy);setRev(undefined);}}/>
                    {n?.title||"节点已删除"} · {c.field==="prompt"?"提示词":c.field==="title"?"标题":"正文"} {changed&&<strong>原文已变化，请取消勾选</strong>}</label>
                    <div className="pc-diff"><div><small>原稿</small><pre>{c.before||"（空）"}</pre></div>
                    <div><small>改后</small><pre>{c.after}</pre></div></div>
                </article>;
            })}
            </div>
            <div className="pc-actions"><label><input type="checkbox" checked={ready} disabled={busy} onChange={e=>setRev(e.target.checked?snapshot.revision:undefined)}/>已核对差异，未勾选项不应用</label>
            <button className="primary" disabled={busy||!ready||!chosen.length} onClick={()=>void run(async()=>{
                const committed=await decideDraft(session,draft,chosen,rev!);
                setRev(undefined);setSkip(new Set());setUndo(committed);
                say("已应用 "+chosen.length+" 项，作为一次画布操作保存。");reload();
            })}>应用所选改动</button></div>
        </div>:<>
            <div className="pc-box">
                <h4>本地查找替换</h4>
                <div className="pc-line">
                    <select aria-label="改稿范围" value={field} onChange={e=>setField(e.target.value as typeof field)}>
                        <option value="video">视频提示词</option><option value="image">分镜图提示词</option>
                        <option value="text">上游文字正文</option><option value="title">视频节点标题</option>
                    </select>
                    <span className="sb-hint">已选 {selected.length} 个版本，匹配 {targets.length} 个节点</span>
                </div>
                <div className="pc-diff">
                    <textarea aria-label="查找原文" placeholder="查找原文" value={find} onChange={e=>setFind(e.target.value)}/>
                    <textarea aria-label="替换为" placeholder="替换为" value={replace} onChange={e=>setReplace(e.target.value)}/>
                </div>
                <button className="primary" disabled={busy||!targets.length||!find||find===replace} onClick={()=>void stage(changeSet())}>预览改稿</button>
            </div>
            <div className="pc-box">
                <h4>让 AI 拟稿，人来选</h4>
                <p>画布助手或新版 MCP 可用 <code>canvas_propose_edits</code> 把草稿送到这里。也可以复制所选原文给受信任的助手，将修改后的 JSON 粘回下方。只改 after，保留节点引用及其顺序。</p>
                <div className="pc-line">
                <button disabled={!targets.length||targets.length>200} onClick={()=>void run(async()=>{
                    const changes=targets.map(n=>({id:n.id,field:kind,before:editValue(n,kind),after:editValue(n,kind)}));
                    await navigator.clipboard.writeText(JSON.stringify({changes},null,2));say("已复制所选原文，请确认有权分享后再交给助手。");
                })}>复制所选改稿模板</button>
                <button disabled={busy||!paste.trim()} onClick={()=>{
                    try{const {changes}=proposalSchema.parse(JSON.parse(paste));void stage(changes);}
                    catch{say("格式不正确。请保留 changes 数组及每项的 id、field、before、after。");}
                }}>导入并核对</button></div>
                <textarea aria-label="粘贴改稿 JSON" placeholder="粘贴只含 changes 的 JSON 草稿，最多 200 项" value={paste} onChange={e=>setPaste(e.target.value)}/>
            </div>
        </>}
    </div>;
}
