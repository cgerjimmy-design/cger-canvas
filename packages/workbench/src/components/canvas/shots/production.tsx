import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ArrowRight, Check, Copy, FileCheck2, Layers, LockKeyhole, Search, UnlockKeyhole } from "lucide-react";
import localforage from "localforage";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { storage } from "@workbench/services/storage/runtime";
import { branch } from "./graph";
import { ProductionImpact } from "./production-impact";
import { ProductionCost } from "./production-cost";
import { EditPanel } from "./production-edit-panel";
import { draftEvent, readDraft, type Draft } from "./production-edits";
import { setLocked } from "./production-lock";
import { diagnosticCard, failureAdvice, productionRows, setProductionMeta, stateText } from "./production-data";
import { recoverOriginal } from "../work/originals";
import "./production.css";

type Props={session:CanvasSession;initial:string[];close:()=>void;locate:(id:string)=>void;compare:()=>void;
    append:(ids:string[])=>void;recoverOrderOnly:(nodeId:string)=>Promise<unknown>};
type Tab="镜头任务"|"参考变更"|"AI 批改"|"预算与成本";
const timeline=localforage.createInstance({name:"cger-editor",storeName:"sequences"});
type Sequence={sources:{id:string;storageKey?:string;url?:string}[]};
type Row=ReturnType<typeof productionRows>["rows"][number];
const needs=new Set(["check","download","error","missing"]);
const limit=40;
export default function Production({session,initial,close,locate,compare,append,recoverOrderOnly}:Props){
    const snap=useSyncExternalStore(session.subscribe,session.getSnapshot);
    const project=session.projectId;
    const [tab,show]=useState<Tab>("镜头任务");
    const [chosen,choose]=useState(()=>new Set(initial.length?initial:snap.selection.nodeIds));
    const [episode,filter]=useState("");
    const [episodeName,nameEpisode]=useState<string>();
    const [query,find]=useState("");
    const [status,setStatus]=useState("");
    const [page,setPage]=useState(0);
    const [notice,report]=useState("");
    const [busy,setBusy]=useState(false);
    const [card,display]=useState("");
    const [verified,verify]=useState(new Map<string,boolean>());
    const [cut,mark]=useState(new Set<string>());
    const [cutRead,setCutRead]=useState(false);
    const [draft,setDraft]=useState<Draft|null>(null);
    const [updates,refresh]=useState(0);
    const progress=useRef(false);
    const data=useMemo(()=>productionRows(snap,verified),[snap.nodes,snap.connections,project,verified]);
    const {rows,shots}=data;
    const selected=useMemo(()=>rows.filter(x=>chosen.has(x.video.id)).map(x=>x.video.id),[rows,chosen]);
    const episodes=[...new Set(shots.map(s=>s.episode))];
    useEffect(()=>{
        let live=true;
        const update=()=>refresh(i=>i+1);
        const incoming=(e:Event)=>{if((e as CustomEvent).detail===project)update();};
        window.addEventListener(draftEvent,incoming);
        readDraft(project).then(value=>{if(live)setDraft(value);}).catch(()=>{if(live)report("读取改稿草稿失败，请核对本机存储。");});
        return ()=>{live=false;window.removeEventListener(draftEvent,incoming);};
    },[project,updates]);
    useEffect(()=>{
        let live=true;
        timeline.getItem<Sequence>("v1:"+project).then(sequence=>{
            if(!live)return;
            mark(new Set((sequence?.sources??[]).map(x=>JSON.stringify([x.id,x.storageKey||x.url]))));
            setCutRead(true);
        }).catch(()=>{if(live)report("时间线暂时不可读，未判断是否入剪。");});
        return ()=>{live=false;};
    },[project]);
    const inCut=(r:Row)=>cut.has(JSON.stringify([r.video.id,r.video.metadata?.storageKey||r.video.metadata?.content]));
    const queryText=query.trim().toLowerCase();
    const filtered=rows.filter(r=>
        (!episode||r.shot.episode===episode) &&
        (!queryText||[r.video.title,r.shot.label,r.text?.metadata?.content,r.video.metadata?.prompt,r.video.metadata?.composerContent].some(t=>t?.toLowerCase().includes(queryText))) &&
        (!status || (status==="need"?needs.has(r.state):status==="locked"?r.locked:status==="edit"?inCut(r):status==="chosen"?chosen.has(r.video.id):r.state===status)));
    const currentPage=Math.min(page,Math.max(0,Math.ceil(filtered.length/limit)-1));
    const part=filtered.slice(currentPage*limit,(currentPage+1)*limit);
    const all=part.length>0&&part.every(r=>chosen.has(r.video.id));
    const toggle=(ids:string[],enable:boolean)=>choose(prev=>{
        const s=new Set(prev);for(const id of ids)if(enable)s.add(id);else s.delete(id);return s;
    });
    async function run(fn:()=>Promise<string>){
        if(progress.current)return;
        progress.current=true;setBusy(true);report("");
        try{report(await fn());}
        catch(e){
            if(!session.signal.aborted)report((e as Error)?.message==="SAVE_FAILED"?"操作已在画布内完成，但保存失败。请保留窗口并检查本机存储。":"操作未完成。请核对原件、任务凭证、锁定状态和磁盘权限，未提交生成。");
        } finally{progress.current=false;setBusy(false);}
    }
    function writable(){
        if(session.hasActivePreview()||session.getSnapshot().revision!==snap.revision)throw Error("STALE_VIEW");
    }
    async function flush(){
        try{await session.flush();}catch{throw Error("SAVE_FAILED");}
    }
    async function checkFiles(){
        const picks=rows.filter(row=>!selected.length||chosen.has(row.video.id));
        const ids=[...new Set(picks.map(row=>row.video.metadata?.storageKey).filter((x):x is string=>!!x))];
        const result=new Map(verified);
        let missing=0;
        for(const id of ids){
            session.signal.throwIfAborted();
            const blob=await storage.media.getItem<Blob>(id);
            const ok=!!blob?.size;
            result.set(id,ok); if(!ok)missing++;
        }
        verify(result);
        return "已核对本机应用库 "+ids.length+" 个原件，缺失 "+missing+" 个。项目文件夹副本请在顶部「本机保存」中核对。";
    }
    const add=async (adopted:Row[])=>{
        if(!adopted.length)return "没有已采用的本机视频。";
        for(const r of adopted){
            if(!r.video.metadata?.storageKey || !(await storage.media.getItem<Blob>(r.video.metadata.storageKey))?.size)
                return "原件已不可用，请先补存。";
        }
        writable();
        append(adopted.map(x=>x.video.id));
        return "";
    };
    function lookup(row:Row){
        if(row.state==="download"&&!row.video.metadata?.webVideoTask){
            if(!window.confirm("仅从这条镜头现有的原件地址补下载，可能访问原素材服务。继续？"))return;
            void run(async()=>{await recoverOriginal(session,row.video.id);return "已补存原件。";});
        }else{
            // The existing recovery dialog can open its own order picker.
            close();void recoverOrderOnly(row.video.id).catch(()=>{if(!session.signal.aborted)window.alert("原订单核对未完成。请在原节点核对任务状态，勿重复生成。");});
        }
    }
    const adopted=rows.filter(x=>x.adopted&&(!episode||x.shot.episode===episode));
    const pending=rows.filter(x=>needs.has(x.state)).length;
    return <div className="pc">
        <div className="pc-nav">
        {(["镜头任务","参考变更","AI 批改","预算与成本"] as const).map(t=><button key={t} aria-pressed={tab===t} onClick={()=>{show(t);report("");display("");}}>{t}{t==="AI 批改"&&draft?" · 待审":""}</button>)}
        <span className="grow"/><span className="sb-hint">勾选 {selected.length} 个版本</span>
        </div>
        {notice&&<div role="status" className="pc-note">{notice}</div>}
        {tab==="镜头任务"&&<>
        <div className="pc-metrics">
            <div><small>镜头</small><b>{shots.length}</b></div>
            <div><small>视频版本</small><b>{rows.length}</b></div>
            <button aria-pressed={status==="need"} onClick={()=>{filter("");find("");setStatus(status==="need"?"":"need");setPage(0);}}><small>待处理</small><b>{pending}</b></button>
            <div><small>已采用</small><b>{shots.filter(s=>s.adoptedId).length}</b></div>
        </div>
        <div className="pc-line">
            <label><Search size={15}/><input type="search" aria-label="筛选镜头" placeholder="镜头或提示词" value={query} onChange={e=>{find(e.target.value);setPage(0);}}/></label>
            <select value={episode} aria-label="筛选集数" onChange={e=>{filter(e.target.value);setPage(0);}}>
                <option value="">全部集数</option>{episodes.map(x=><option key={x}>{x}</option>)}
            </select>
            <select value={status} aria-label="筛选状态" onChange={e=>{setStatus(e.target.value);setPage(0);}}>
                <option value="">全部状态</option><option value="need">只看待处理</option>
                {Object.entries(stateText).map(([key,value])=><option key={key} value={key}>{value}</option>)}
                <option value="locked">已锁镜</option><option value="chosen">已勾选</option><option disabled={!cutRead} value="edit">已入剪</option>
            </select>
            <button disabled={busy} onClick={()=>void run(checkFiles)}><FileCheck2/>核对本机原件</button>
            <button onClick={compare}>对比版本</button>
        </div>
        <div className="pc-line">
            <label><input type="checkbox" aria-label="全选本页" checked={all} disabled={!part.length} onChange={()=>toggle(part.map(r=>r.video.id),!all)}/>本页</label>
            <span className="sb-hint">{filtered.length} 个版本 · 勾选跨页保留</span>
            <button onClick={()=>choose(new Set())} disabled={!selected.length}>取消勾选</button>
            <button disabled={!selected.length||busy} onClick={()=>nameEpisode(episode||"第 1 集")}>设置集数</button>
            {episodeName!==undefined&&<>
                <input value={episodeName} maxLength={100} aria-label="集名" onChange={e=>nameEpisode(e.target.value)}/>
                <button disabled={!selected.length||busy||!episodeName.trim()} onClick={()=>void run(async()=>{
                    const ids=new Set(rows.filter(x=>chosen.has(x.video.id)).flatMap(x=>x.shot.videoIds));
                    writable();
                    session.transact([...ids].map(id=>({type:"update_node" as const,id,metadata:{productionEpisode:episodeName.trim()}})),{source:{kind:"ui"}});
                    await flush();nameEpisode(undefined);filter("");return "已更新集数，可在画布撤销。";
                })}>应用到全部版本</button>
                <button onClick={()=>nameEpisode(undefined)}>取消</button>
            </>}
            <span className="grow"/>
            {filtered.length>limit&&<><button disabled={!currentPage} onClick={()=>setPage(currentPage-1)}>上一页</button>
                <span>{currentPage+1} / {Math.ceil(filtered.length/limit)}</span><button disabled={(currentPage+1)*limit>=filtered.length} onClick={()=>setPage(currentPage+1)}>下一页</button></>}
        </div>
        <div className="pc-list">
        {part.map(row=>{
            const {video,shot,adopted,locked,state}=row;
            const m=video.metadata;
            const order=state==="check"||state==="download"||state==="queued";
            return <article key={video.id} className={"pc-shot "+(chosen.has(video.id)?"chosen":"")}>
                <input type="checkbox" aria-label={"勾选 "+video.title} checked={chosen.has(video.id)} onChange={e=>toggle([video.id],e.target.checked)}/>
                <div className="pc-name"><b>{video.title||"未命名视频"}</b>
                <small>{shot.episode} · 版本 {shot.videoIds.indexOf(video.id)+1}/{shot.videoIds.length}{cutRead&&inCut(row)?" · 已入剪":""}{locked?" · 已锁镜":""}</small>
                {needs.has(state)&&<small className="pc-advice">{state==="download"?"只取原结果，不再下单。":state==="missing"?"检查原文件或从已备份素材恢复。":failureAdvice(video)}</small>}</div>
                <span className={"pc-tag "+(needs.has(state)?"needs":"")}>{stateText[state]}</span>
                <div className="pc-tools">
                    {order&&<button disabled={busy} onClick={()=>lookup(row)}>{state==="download"?"补下载":"核对原单"}</button>}
                    {row.available&&!order&&<button disabled={busy} aria-pressed={adopted} onClick={()=>void run(async()=>{
                        if(!adopted&&(!m?.storageKey||!(await storage.media.getItem<Blob>(m.storageKey))?.size))return "请先核对本机原件。";
                        if(!adopted&&shot.adoptedId&&!window.confirm("改用这个版本？上一版本的原片和费用记录会保留。"))return "";
                        writable();setProductionMeta(session,row,snap.revision);await flush();
                        return adopted?"已取消采用。":"已采用当前版本，原片和现有剪辑均保留。";
                    })}><Check/>{adopted?"取消采用":"采用"}</button>}
                    <button disabled={busy} onClick={()=>void run(async()=>{
                        writable();setLocked(session,video.id,!locked);await flush();return locked?"已解锁。":"已锁定，AI 批改与新生成将受限。";
                    })}>{locked?<UnlockKeyhole/>:<LockKeyhole/>}{locked?"解锁":"锁镜"}</button>
                    <button disabled={busy||locked||order} onClick={()=>void run(async()=>{
                        writable();const id=branch(session,video.id);await flush();toggle([id],true);
                        return "已另建版本并勾选，未提交生成。";
                    })}><Layers/>另建版本</button>
                    <button onClick={()=>locate(video.id)}>定位</button>
                    <button aria-label={"诊断 "+video.title} title="查看脱敏诊断卡" onClick={()=>display(diagnosticCard(video,state,snap.connections.filter(e=>e.toNodeId===video.id).length))}><Copy/></button>
                </div>
            </article>;
        })}
        {!part.length&&<p className="sb-empty">{rows.length?"没有符合条件的镜头。":"请先在「批量分镜」或「短剧制作」里建立镜头，也可以导入视频。"}</p>}
        </div>
        {card&&<div className="pc-note"><pre>{card}</pre><div className="pc-line">
            <button onClick={()=>void run(async()=>{await navigator.clipboard.writeText(card);return "已复制脱敏诊断卡，未向外发送。";})}>复制诊断卡</button>
            <button onClick={()=>display("")}>收起</button></div></div>}
        <div className="pc-line"><span className="sb-hint">每镜只采用一个版本。采用标记不改变现有时间线。</span><span className="grow"/>
            <button disabled={!adopted.length||busy} onClick={()=>void run(()=>add(adopted))}>追加{episode||"全部"}已采用片段 ({adopted.length})</button>
            <button className="primary" onClick={()=>show("预算与成本")}>去预检 <ArrowRight/></button>
        </div>
        </>}
        {tab==="参考变更"&&<div className="pc-scroll"><ProductionImpact session={session} selectedIds={selected} onLocate={locate}/></div>}
        {tab==="预算与成本"&&<div className="pc-scroll"><ProductionCost session={session} shots={shots} selectedIds={selected} onLocate={locate}/></div>}
        {tab==="AI 批改"&&<div className="pc-scroll"><EditPanel session={session} rows={rows} draft={draft} selected={selected}
            reload={()=>refresh(i=>i+1)} back={()=>show("镜头任务")}/></div>}
    </div>;
}
