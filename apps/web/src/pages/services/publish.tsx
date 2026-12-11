import { useEffect, useRef, useState } from "react";
import { jsonPost, request } from "./api";
type Account = { platform:string; name:string; account_key?:string };
type Platform = { platform:string; name:string; enabled:boolean };
type HistoryItem = { publish_id?:string; id?:string; title?:string; status?:string; created_at?:string };
type Output = {id:string;name:string;url:string;type:string};
const base = "/cw/bridge/publisher/v1";
const key = (a:Account)=>JSON.stringify([a.platform,a.account_key||a.name]);

async function videoCover(file:Blob) {
    const video=document.createElement("video");
    const url=URL.createObjectURL(file);
    try {
        await new Promise<void>((ok,fail)=>{
            const timer=setTimeout(()=>fail(Error("视频封面读取超时，请使用图片或平台默认封面。")),15000);
            video.muted=true;video.preload="auto";
            video.onloadeddata=()=>{clearTimeout(timer);ok();};
            video.onerror=()=>{clearTimeout(timer);fail(Error("浏览器无法解码这段视频，请改用图片封面。"));};
            video.src=url;
        });
        const canvas=document.createElement("canvas"), scale=Math.min(1,1280/Math.max(video.videoWidth,video.videoHeight));
        canvas.width=Math.round(video.videoWidth*scale);canvas.height=Math.round(video.videoHeight*scale);
        canvas.getContext("2d")!.drawImage(video,0,0,canvas.width,canvas.height);
        return await new Promise<Blob>((ok,fail)=>canvas.toBlob(b=>b?ok(b):fail(Error("无法读取视频封面。")),"image/jpeg",0.88));
    }finally{video.removeAttribute("src");video.load();URL.revokeObjectURL(url);}
}

export default function Publish() {
    const [platforms,setPlatforms]=useState<Platform[]>([]);
    const [platform,setPlatform]=useState("");
    const [accounts,setAccounts]=useState<Account[]>([]);
    const [targets,setTargets]=useState<string[]>([]);
    const [history,setHistory]=useState<HistoryItem[]>([]);
    const [outputs,setOutputs]=useState<Output[]>([]);
    const [local,setLocal]=useState<File>();
    const [output,setOutput]=useState("");
    const [title,setTitle]=useState("");
    const [description,setDescription]=useState("");
    const [tags,setTags]=useState("");
    const [coverMode,setCoverMode]=useState("default");
    const [cover,setCover]=useState<File>();
    const [stage,setStage]=useState<"edit"|"review">("edit");
    const [receipt,setReceipt]=useState("");
    const [busy,setBusy]=useState(false);
    const [message,setMessage]=useState("");
    const [receiptState,setReceiptState]=useState("");
    const submission=useRef<{signature:string;file:Blob;fileId?:string;coverId?:string;id:string}|undefined>(undefined);
    const locked=useRef(false);
    async function run(action:()=>Promise<void>){
        if(locked.current)return;
        locked.current=true;setBusy(true);setMessage("");
        try{await action();}catch(e){setMessage((e as Error).message);}finally{locked.current=false;setBusy(false);}
    }
    async function refresh(){
        const [p,a,h]=await Promise.all([request(base+"/platforms"),request(base+"/accounts"),request(base+"/publish/history?days=30")]);
        const list:Platform[]=(await p.json()).platforms||[];
        setPlatforms(list);setPlatform(current=>list.some(p=>p.platform===current)?current:list.find(p=>p.enabled)?.platform||"");
        setAccounts((await a.json()).accounts||[]);setHistory((await h.json()).items||[]);
    }
    useEffect(()=>{
        void run(refresh);
        void request("/cw/video/jobs").then(r=>r.json()).then(data=>{
            const files=(Array.isArray(data)?data:data.jobs||[]).flatMap((j:{outputs?:Output[]})=>j.outputs||[]);
            setOutputs([...new Map<string,Output>(files.filter((f:Output)=>f.type?.startsWith("video/")).map((f:Output)=>[f.id,f] as const)).values()]);
        }).catch(()=>{});
    },[]);
    const selected=accounts.filter(a=>targets.includes(key(a)));
    async function publish(){
        const ready=outputs.find(f=>f.id===output);
        if(!local&&!ready)throw Error("请先选择成片。");
        const signature=JSON.stringify([local?[local.name,local.size,local.lastModified]:output,title,description,tags,targets,coverMode,coverMode==="file"&&cover?[cover.name,cover.size,cover.lastModified]:null]);
        if(submission.current?.signature!==signature){
            const file=local||await (await request(ready!.url)).blob();
            let previous;
            try{previous=JSON.parse(sessionStorage.getItem("cw-publish-receipt")||"null");}catch{}
            submission.current={signature,file,id:previous?.signature===signature?previous.id:crypto.randomUUID()};
        }
        const entry=submission.current;
        sessionStorage.setItem("cw-publish-receipt",JSON.stringify({signature,id:entry.id}));
        if(!entry.fileId){
            const fileUrl=base+"/files?name="+encodeURIComponent(local?.name||ready?.name||"video.mp4");
            const result=await (await request(fileUrl,{method:"POST",headers:{"Content-Type":entry.file.type||"video/mp4"},body:entry.file})).json();
            if(typeof result.file_id!=="string")throw Error("发布器没有确认文件上传。");
            entry.fileId=result.file_id;
        }
        if(coverMode!=="default"&&!entry.coverId){
            const image=coverMode==="frame"?await videoCover(entry.file):cover;
            if(!image)throw Error("请先选择封面图片。");
            const name=coverMode==="frame"?"cover.jpg":cover!.name;
            const saved=await (await request(base+"/files?name="+encodeURIComponent(name),{method:"POST",body:image,headers:{"Content-Type":image.type}})).json();
            if(!saved.file_id)throw Error("发布器没有确认封面，请重新核对。");
            entry.coverId=saved.file_id;
        }
        const payload={idempotency_key:entry.id,mode:"confirmed",targets:selected.map(a=>({platform:a.platform,account:a.name,account_key:a.account_key})),
            content:{kind:"video",ai_generated:true,file_id:entry.fileId,...(entry.coverId?{thumbnail_file_id:entry.coverId}:{}),title:title.trim(),description:description.trim(),tags:tags.split(/[,，]/).map(s=>s.trim()).filter(Boolean)}};
        const result=await (await request(base+"/publish",jsonPost(payload))).json();
        if(!result.publish_id)throw Error("未取得发布回执。请查看发布历史核对状态。");
        setReceipt(result.publish_id);setReceiptState(result.status||"已提交");setStage("edit");setMessage("已交给发布器，可以凭回执查询平台结果。");
        submission.current=undefined;sessionStorage.removeItem("cw-publish-receipt");
        await refresh();
    }
    async function lookup(id:string){
        const d=await (await request(base+"/publish/"+encodeURIComponent(id))).json();
        setReceipt(id);setReceiptState([d.status,...(d.items||[]).map((i:{platform?:string;status?:string;message?:string})=>[i.platform,i.status,i.message].filter(Boolean).join(" · "))].filter(Boolean).join(" / ")||"等待平台返回");
    }
    return <><div className="cw-service-title"><h2>成片发布</h2><button disabled={busy} onClick={()=>run(refresh)}>刷新账号与历史</button></div>
        <p className="cw-help">选择本机成片和接收账号，核对发布内容后提交。发布记录以平台回执为准。</p>
        {stage==="review"?<div className="cw-review"><h3>确认发布内容</h3><strong>{title}</strong><p>{description}</p>
            <p>{local?.name||outputs.find(f=>f.id===output)?.name}</p><p>{selected.map(a=>a.platform+" / "+a.name).join("、")}</p>
            <div className="cw-control-row"><button disabled={busy} onClick={()=>setStage("edit")}>返回编辑</button><button disabled={busy} className="cw-primary" onClick={()=>run(publish)}>确认发布到所选账号</button></div></div>
        :<><label>本机视频<input type="file" accept="video/*" onChange={e=>{setLocal(e.target.files?.[0]);setOutput("");}}/></label>
            {!!outputs.length&&<label>或选择工坊成片<select value={output} onChange={e=>{setOutput(e.target.value);setLocal(undefined);}}><option value="">选择成片</option>{outputs.map(o=><option key={o.id} value={o.id}>{o.name}</option>)}</select></label>}
            <label>标题<input value={title} onChange={e=>setTitle(e.target.value)}/></label><label>作品描述<textarea value={description} onChange={e=>setDescription(e.target.value)}/></label>
            <label>标签<input placeholder="多个标签用逗号分隔" value={tags} onChange={e=>setTags(e.target.value)}/></label>
            <label>封面<select value={coverMode} onChange={e=>setCoverMode(e.target.value)}><option value="default">平台默认</option><option value="frame">从成片截取首帧</option><option value="file">上传图片</option></select></label>
            {coverMode==="file"&&<label>封面图片<input type="file" accept="image/*" onChange={e=>setCover(e.target.files?.[0])}/></label>}
            <h3>目标账号</h3>{accounts.length?accounts.map(a=><label className="cw-check" key={key(a)}><input type="checkbox" checked={targets.includes(key(a))} onChange={e=>setTargets(items=>e.target.checked?[...items,key(a)]:items.filter(i=>i!==key(a)))}/>{a.platform} · {a.name}</label>):<p className="cw-help">尚未读到可用的发布账号。</p>}
            <div className="cw-control-row"><select aria-label="登录平台" value={platform} onChange={e=>setPlatform(e.target.value)}><option value="">选择平台</option>{platforms.filter(p=>p.enabled).map(p=><option key={p.platform} value={p.platform}>{p.name}</option>)}</select>
                <button disabled={!platform||busy} onClick={()=>run(async()=>{await request(base+"/accounts/login",jsonPost({platform,mode:"new",request_id:crypto.randomUUID()}));setMessage("请在发布器弹出的平台窗口完成登录，再刷新账号。");})}>登录发布账号</button></div>
            <button className="cw-primary" disabled={!title.trim()||!selected.length||(!local&&!output)||(coverMode==="file"&&!cover)||busy} onClick={()=>setStage("review")}>核对发布内容</button></>}
        <p role="status">{message}</p>{receipt&&<div className="cw-control-row"><small>回执 {receipt} · {receiptState}</small><button disabled={busy} onClick={()=>run(()=>lookup(receipt))}>查询</button></div>}
        <hr/><h3>近 30 天的发布记录</h3>{history.length?history.map((h,i)=><div className="cw-service-row" key={h.publish_id||h.id||i}><span>{h.title||h.publish_id||h.id}</span><small>{h.status}</small><button disabled={busy||!(h.publish_id||h.id)} onClick={()=>run(()=>lookup((h.publish_id||h.id)!))}>查看回执</button></div>):<small>尚未读到发布记录。</small>}</>;
}
