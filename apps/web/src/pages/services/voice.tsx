import { useEffect, useRef, useState } from "react";
import { download, jsonPost, request } from "./api";
type Segment = { start: number; end: number; text: string };
type AsrStatus = { ready: boolean; message?: string };
function timestamp(seconds: number) {
    const millis = Math.round(Math.max(0, seconds) * 1000);
    return new Date(millis).toISOString().slice(11,23).replace(".",",");
}

export default function Voice() {
    const [source,setSource] = useState<File>();
    const [transcript,setTranscript] = useState("");
    const [segments,setSegments] = useState<Segment[]>([]);
    const [asr,setAsr] = useState<AsrStatus>();
    const [voices,setVoices] = useState<{id:string;name:string}[]>([]);
    const [voice,setVoice] = useState("");
    const [text,setText] = useState("");
    const [audio,setAudio] = useState<Blob>();
    const [url,setUrl] = useState("");
    const [message,setMessage] = useState("");
    const [busy,setBusy] = useState("");
    const [recording,setRecording] = useState(false);
    const recorder = useRef<MediaRecorder|null>(null);
    const transcription = useRef<AbortController | null>(null);
    const mounted = useRef(false);
    useEffect(()=>{mounted.current = true; return ()=>{ mounted.current = false; transcription.current?.abort(); const r = recorder.current; if(r?.state === "recording") r.stop(); r?.stream.getTracks().forEach(t=>t.stop()); };},[]);
    useEffect(()=>{if(!audio) return; const next=URL.createObjectURL(audio);setUrl(next);return ()=>URL.revokeObjectURL(next);},[audio]);
    useEffect(() => {
        const controller = new AbortController();
        void request("/cw/asr/health", { signal: controller.signal }).then((response) => response.json()).then((status: AsrStatus) => {
            if (!controller.signal.aborted) setAsr(status);
        }).catch(() => {
            if (!controller.signal.aborted) setAsr({ ready: false });
        });
        return () => controller.abort();
    }, []);
    useEffect(()=>{
        const controller = new AbortController();
        void request("/cw/voice/windows", {signal:controller.signal})
            .then(r=>r.json()).then(data=>{
                if(controller.signal.aborted) return;
                const list: {id:string;name:string}[] = (Array.isArray(data) ? data : []).flatMap((v: string|{id?:string;name?:string}) =>
                    typeof v === "string" ? [{id:v,name:v}] : v.id ? [{id:v.id,name:v.name||v.id}] : []);
                setVoices(list);setVoice(list[0]?.id||"");
            }).catch(e=>{if(!controller.signal.aborted)setMessage(e.message);});
        return ()=>controller.abort();
    },[]);
    async function run(action:string, fn:()=>Promise<void>) {
        setBusy(action);setMessage("");
        try { await fn(); } catch(e) { setMessage((e as Error).message); } finally { setBusy(""); }
    }
    async function record() {
        if (recording) {recorder.current?.stop();return;}
        await run("record",async()=>{
            const stream=await navigator.mediaDevices.getUserMedia({audio:true});
            if (!mounted.current) {stream.getTracks().forEach(t=>t.stop());return;}
            let rec:MediaRecorder;
            try { rec=new MediaRecorder(stream); } catch(e) {stream.getTracks().forEach(t=>t.stop());throw e;}
            recorder.current=rec;const chunks:BlobPart[]=[];
            rec.ondataavailable=e=>{if(e.data.size)chunks.push(e.data);};
            rec.onstop=()=>{stream.getTracks().forEach(t=>t.stop());if(mounted.current){setSource(new File(chunks,"麦克风录音.webm",{type:rec.mimeType}));setRecording(false);} };
            rec.start();setRecording(true);
        });
    }
    function transcribe() {return run("asr",async()=>{
        if(!source)return;
        const controller = new AbortController();
        transcription.current = controller;
        const { signal } = controller;
        try {
            const status: AsrStatus = await request("/cw/asr/health", { signal }).then((response) => response.json());
            signal.throwIfAborted();
            setAsr(status);
            if (!status.ready) throw Error(status.message || "本机 Whisper 暂未就绪。");
            const response = await request("/cw/asr/transcribe", { method: "POST", body: source, signal });
            const data = await response.json();
            signal.throwIfAborted();
            if(typeof data.text !== "string")throw Error("语音接口没有返回文字。");
            setTranscript(data.text);setSegments((data.segments||[]).filter((s:Segment)=>Number.isFinite(s.start)&&Number.isFinite(s.end)&&typeof s.text==="string"));
            setMessage(data.text.trim() ? "已使用本机 Whisper 转写。" : "音频中没有识别到可转写的语音。");
        } catch (error) {
            if (!signal.aborted) throw error;
        } finally {
            if (transcription.current === controller) transcription.current = null;
        }
    });}
    function synthesize(){return run("tts",async()=>{
        const response=await request("/cw/voice/windows", jsonPost({text,voice}));
        const blob=await response.blob();
        if(!blob.type.startsWith("audio/") && blob.type!=="application/octet-stream")throw Error("配音接口没有返回音频文件。");
        setAudio(blob);
    });}
    return <><h2>语音转文字</h2><p className="cw-help">选择音视频或录制声音。{asr?.ready ? "使用本机 Whisper 转写。" : asr ? "本机 Whisper 暂未就绪。" : "正在检查本机 Whisper。"}</p>
        {asr?.message && <p className="cw-help">{asr.message}</p>}
        <div className="cw-control-row"><label>音视频文件<input type="file" accept="audio/*,video/*" disabled={busy === "asr" || recording} onChange={e=>{setSource(e.target.files?.[0]);setTranscript("");setSegments([]);}}/></label>
            <button disabled={!!busy} onClick={record}>{recording?"结束录音":"麦克风录音"}</button><button disabled={!source||recording||!!busy} onClick={transcribe}>{busy==="asr"?"正在转写…":"转写"}</button></div>
        {source&&<small>{source.name}</small>}
        {transcript&&<><textarea aria-label="转写文字" value={transcript} onChange={e=>setTranscript(e.target.value)}/><div className="cw-control-row"><button onClick={()=>setText(transcript)}>用于配音</button>
            {!!segments.length&&<button onClick={()=>download(new Blob([segments.map((s,i)=>`${i+1}\r\n${timestamp(s.start)} --> ${timestamp(s.end)}\r\n${s.text.trim()}\r\n`).join("\r\n")],{type:"text/plain;charset=utf-8"}),"转写字幕.srt")}>导出时间轴字幕</button>}</div></>}
        <hr/><h2>制作配音</h2><div className="cw-control-row">
            <label>Windows 音色<select value={voice} onChange={e=>setVoice(e.target.value)}><option value="">系统默认</option>{voices.map(v=><option key={v.id} value={v.id}>{v.name}</option>)}</select></label></div>
        <label>配音文案<textarea value={text} onChange={e=>setText(e.target.value)} placeholder="输入旁白或对白…"/></label>
        <div className="cw-control-row"><button className="cw-primary" disabled={!text.trim()||!!busy} onClick={synthesize}>{busy==="tts"?"正在合成…":"生成配音"}</button>{audio&&<button onClick={()=>download(audio,"崇伍配音.wav")}>下载 WAV</button>}</div>
        {url&&<audio controls src={url}/>}<p role="status">{message}</p></>;
}
