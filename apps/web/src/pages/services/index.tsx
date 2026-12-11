import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { useConfigStore } from "@workbench/stores/use-config-store";
import { readLocalConnections, syncLocalMuse, type LocalConnections } from "../../../../../chongwu/ui/local-bindings";
import { MuseAccountActions } from "../../../../../chongwu/ui/muse-account-actions";
import Voice from "./voice";
import Publish from "./publish";
import Skills from "./skills";
import ImportMedia from "./import-media";
import CustomVideoPage from "./custom-video";
import PostProduction from "./post-production";
import "./services.css";

const tabs = { connections: "本机连接", imports: "导入素材", voice: "声音制作", post: "后期合成", publish: "成片发布", skills: "技能库" };
const services = { muse: "本机 Muse", publisher: "发布服务" };

function ConnectionsPanel() {
    const [state, setState] = useState<LocalConnections>();
    const [feedback, setFeedback] = useState("");
    const [busy, setBusy] = useState(false);
    async function refresh(syncModels = false) {
        setBusy(true);
        try {
            const connections = await readLocalConnections();
            setState(connections);
            const count = syncModels ? await syncLocalMuse(connections) : 0;
            setFeedback(count ? `已同步 ${count} 个模型。` : "");
        }
        catch (e) {
            setState(undefined);
            setFeedback((e as Error).message);
        }
        finally { setBusy(false); }
    }
    useEffect(() => { void refresh(); }, []);
    const account = state?.museAccounts?.accounts?.find(item => item.id === state.museAccounts.defaultId);
    return <><div className="cw-service-title"><h2>本机连接</h2><button disabled={!!busy} onClick={() => void refresh()}><RefreshCw size={14}/>重新检测</button></div>
        <p className="cw-help">视频生成和文字请求共用设为默认的已授权 Muse 账号。</p>
        {Object.entries(services).map(([id, label]) => <div className="cw-service-row" key={id}>
            <strong>{label}</strong><span className={state?.services[id]?.online ? "cw-online" : ""}>
                {!state ? (busy ? "检测中…" : "状态不可用") : state.services[id]?.online ? "已就绪" : "未连接"}
            </span>
            {id === "muse" && <button disabled={busy || !state} onClick={() => void refresh(true)}>同步模型</button>}
        </div>)}
        {state?.museAccounts?.accounts && <p className="cw-help">
            Muse 账号 {state.museAccounts.accounts.length} 个{account && ` · 默认 ${account.label}`}
        </p>}
        <div className="cw-control-row"><MuseAccountActions onAuthorized={() => void refresh(true)}/>
            <button onClick={()=>useConfigStore.getState().openConfigDialog(false,"builtin:channels")}>配置其他模型渠道</button></div>
        <p role="status">{feedback}</p><hr/><CustomVideoPage/></>;
}

export default function Services() {
    const [params, setParams] = useSearchParams();
    const selection = params.get("tab") || "connections";
    const tab = Object.hasOwn(tabs, selection) ? selection : "connections";
    return <main className="cw-services"><div className="cw-service-inner"><Link to="/" className="cw-back"><ArrowLeft size={15}/>创作工作台</Link>
        <h1>服务中心</h1><nav aria-label="服务分类">{Object.entries(tabs).map(([id,label]) =>
            <button aria-pressed={id === tab} key={id} onClick={()=>setParams({tab:id})}>{label}</button>)}</nav>
        <section key={tab} className="cw-service-box">{tab === "voice" ? <Voice/> : tab === "post" ? <PostProduction/> : tab === "publish" ? <Publish/> : tab === "skills" ? <Skills/> : tab === "imports" ? <ImportMedia/> : <ConnectionsPanel/>}</section>
    </div></main>;
}
