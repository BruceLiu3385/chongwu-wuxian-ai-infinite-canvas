import { useEffect, useState } from "react";
import { jsonPost, request } from "./api";
type Skill = {id:string;name:string;source:string;body?:string};
export default function Skills() {
    const [list,setList]=useState<Skill[]>([]);
    const [source,setSource]=useState("");
    const [query,setQuery]=useState("video prompt");
    const [body,setBody]=useState("");
    const [name,setName]=useState("");
    const [message,setMessage]=useState("");
    const [busy,setBusy]=useState(false);
    async function refresh(){setList((await (await request("/cw/skills")).json()).skills);}
    useEffect(()=>{void refresh().catch(e=>setMessage(e.message));},[]);
    async function run(action:()=>Promise<void>){setBusy(true);setMessage("");try{await action();}catch(e){setMessage((e as Error).message);}finally{setBusy(false);}}
    function preview(text:string,label:string){setBody(text);setName(/^name:\s*["']?(.+?)["']?\s*$/m.exec(text)?.[1]||label);}
    return <><h2>Agent 技能库</h2><p className="cw-help">从本机或 GitHub 导入 Markdown。预览并保存后，可在画布的 CLI 助手中为一次对话选择技能。</p>
        <div className="cw-control-row"><label>查找公开技能<input value={query} onChange={e=>setQuery(e.target.value)}/></label>
        <a className="cw-btn" href={"https://github.com/search?type=repositories&q="+encodeURIComponent(query+" skill")} target="_blank" rel="noreferrer">在 GitHub 查找</a></div>
        <label>GitHub 文件链接<input value={source} onChange={e=>{setSource(e.target.value);setBody("");}} placeholder="https://github.com/作者/仓库/blob/main/SKILL.md"/></label>
        <div className="cw-control-row"><button disabled={busy||!source} onClick={()=>run(async()=>{const d=await (await request("/cw/skills/preview?url="+encodeURIComponent(source))).json();preview(d.body,"GitHub 技能");})}>读取并预览</button>
        <label>或选择本机文件<input type="file" accept=".md,text/markdown" onChange={e=>{const f=e.target.files?.[0];if(f)void run(async()=>{if(f.size>256*1024)throw Error("文件超过 256 KB。");setSource(f.name);preview(await f.text(),f.name);});}}/></label></div>
        {body&&<><label>技能名称<input maxLength={120} value={name} onChange={e=>setName(e.target.value)}/></label>
        <label>Markdown 正文<textarea style={{minHeight:200}} value={body} onChange={e=>setBody(e.target.value)}/></label><button className="cw-primary" disabled={busy||!name.trim()} onClick={()=>run(async()=>{await request("/cw/skills",jsonPost({name,body,source}));setBody("");setSource("");await refresh();setMessage("已加入技能库。");})}>确认保存</button></>}
        <h3>已保存的技能</h3>{list.length?list.map(s=><div className="cw-service-row" key={s.id}><strong>{s.name}</strong><button onClick={()=>run(async()=>{const d=await (await request("/cw/skills/"+s.id)).json();setSource(d.source);preview(d.body,d.name);})}>查看</button>
        <button onClick={()=>run(async()=>{await request("/cw/skills/"+s.id,{method:"DELETE"});await refresh();})}>移除</button></div>):<p className="cw-help">尚未保存技能。</p>}
        <p role="status">{message}</p></>;
}
