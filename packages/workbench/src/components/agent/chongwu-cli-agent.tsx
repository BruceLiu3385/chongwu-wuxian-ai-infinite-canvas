import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { cliCanvasToolError, runCliCanvasTool, stopCliCanvasMediaGeneration, type CliToolRequest } from "@workbench/lib/agent/chongwu-cli-tools";
import { insertCliMedia } from "@workbench/lib/agent/chongwu-cli-media";

type Engine = "codex" | "claude";
type Scope = "read" | "edit" | "generate";
type LoginStatus = { state: "ready" | "installed" | "not_installed" | "login_required" | "unavailable" | "external_auth"; method?: "chatgpt" | "api_key" };
type LoginStatuses = Record<Engine, LoginStatus>;
type VideoChannel = "muse" | "custom";
type Session = { sessionId: string; engines: Record<Engine, boolean> };
type Entry = { role: "user" | "agent"; text: string };
type Skill = { id: string; name: string };
type ImageArtifact = { id: string; name: string; type: string };
type AgentEvent = CliToolRequest | { type: "message"; text: string } | { type: "done"; message: string | null } | { type: "artifacts"; files: ImageArtifact[] };

const scopeDescription: Record<Scope, string> = {
    read: "可以读取画布、选区、模型与任务状态。",
    edit: "可以读取画布、编辑节点和连线、准备生成流程，以及在本机裁切和合并视频。",
    generate: "可以编辑画布，并提交生成、分段复刻和尾帧续接。生成会使用相应渠道的额度。",
};
const videoChannels: { id: VideoChannel; name: string }[] = [
    { id: "muse", name: "崇伍 Muse" },
    { id: "custom", name: "自定义视频渠道" },
];
const loginLabel: Record<LoginStatus["state"], string> = {
    ready: "已登录",
    installed: "已安装",
    not_installed: "未检测到命令行",
    login_required: "需要登录",
    unavailable: "无法检查登录",
    external_auth: "请从已配置的外部终端连接 MCP",
};

async function getLoginStatuses(signal?: AbortSignal): Promise<LoginStatuses> {
    const response = await fetch("/cw/agent/status", { signal, cache: "no-store" });
    if (!response.ok) throw new Error("暂时无法读取本机登录状态。");
    return (await response.json() as { engines: LoginStatuses }).engines;
}

async function post<T>(action: string, body: object, signal?: AbortSignal): Promise<T> {
    const response = await fetch(`/cw/agent/${action}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
        keepalive: action === "close",
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) {
        throw new Error(data.error ?? "请通过崇伍无限画布的本机启动器打开此面板。");
    }
    return data;
}

async function importArtifacts(files: ImageArtifact[], sessionId: string, projectId: string, signal: AbortSignal) {
    const images = await Promise.all(files.map(async ({ id, name, type }) => {
        const response = await fetch("/cw/agent/artifact", {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId, id }), signal,
        });
        if (!response.ok || response.headers.get("content-type") !== type) throw new Error("无法读取本次生图结果。");
        return new File([await response.blob()], name, { type });
    }));
    const nodes = await insertCliMedia(images, projectId, signal);
    void post("artifacts-ack", { sessionId, ids: files.map(({ id }) => id) }, signal).catch(() => {});
    return nodes.length;
}

export function ChongwuCliAgent({ projectId, initialPrompt = "" }: { projectId: string; initialPrompt?: string }) {
    const current = useRef<Session | null>(null);
    const [session, setSession] = useState<Session | null>(null);
    const [engine, setEngine] = useState<Engine>("codex");
    const [scope, setScope] = useState<Scope>("edit");
    const [loginStatuses, setLoginStatuses] = useState<LoginStatuses>();
    const [checkingLogin, setCheckingLogin] = useState(true);
    const [videoChannel, setVideoChannel] = useState<VideoChannel | "">("");
    const [configuredChannels, setConfiguredChannels] = useState<VideoChannel[]>();
    const [captureImages, setCaptureImages] = useState(false);
    const [skills, setSkills] = useState<Skill[]>([]);
    const [skillId, setSkillId] = useState("");
    const submitting = useRef<AbortController | null>(null);
    const [prompt, setPrompt] = useState(initialPrompt);
    const [status, setStatus] = useState("正在连接当前画布…");
    const [running, setRunning] = useState(false);
    const [entries, setEntries] = useState<Entry[]>([]);
    const selectedLogin = loginStatuses?.[engine];
    const canSend = Boolean(session?.engines[engine]) && (engine === "claude" || !checkingLogin && selectedLogin?.state === "ready");
    const authorization = { scope, videoChannel: scope === "generate" && videoChannel ? videoChannel : undefined };

    useEffect(() => {
        const controller = new AbortController();
        void getLoginStatuses(controller.signal).then((states) => {
            if (!controller.signal.aborted) setLoginStatuses(states);
        }).catch(() => {}).finally(() => {
            if (!controller.signal.aborted) setCheckingLogin(false);
        });
        void fetch("/cw/video/health", { signal: controller.signal }).then(async (response) => {
            if (!response.ok) return;
            const { provider } = await response.json() as { provider?: { localConfigured?: boolean; customConfigured?: boolean } };
            if (!provider || controller.signal.aborted) return;
            const channels: VideoChannel[] = provider.localConfigured ? ["muse"] : [];
            if (provider.customConfigured) channels.push("custom");
            setConfiguredChannels(channels);
        }).catch(() => {});
        void fetch("/cw/skills", { signal: controller.signal }).then(async (response) => {
            if (!response.ok) return;
            const data = await response.json() as { skills?: Skill[] };
            if (!controller.signal.aborted && Array.isArray(data.skills)) setSkills(data.skills);
        }).catch(() => {});
        return () => controller.abort();
    }, []);

    useEffect(() => {
        const controller = new AbortController();
        let opened: Session | undefined;
        const connect = async () => {
            try {
                opened = await post<Session>("open", { projectId });
                const { sessionId } = opened;
                if (controller.signal.aborted) {
                    await post("close", { sessionId }).catch(() => {});
                    return;
                }
                current.current = opened;
                setSession(opened);
                if (!opened.engines.codex && opened.engines.claude) setEngine("claude");
                setStatus("已连接当前画布。");

                while (!controller.signal.aborted) {
                    const { events } = await post<{ events: AgentEvent[] }>("events", { sessionId }, controller.signal);
                    for (const event of events) {
                        controller.signal.throwIfAborted();
                        if (event.type === "message") setEntries((previous) => [...previous, { role: "agent", text: event.text }]);
                        if (event.type === "artifacts") {
                            const text = await importArtifacts(event.files, sessionId, projectId, controller.signal)
                                .then((count) => `已将本次 Codex 生图结果添加到画布，共 ${count} 张。`, () => "本次 Codex 生图结果未能插入画布。");
                            setEntries((previous) => [...previous, { role: "agent", text }]);
                        }
                        if (event.type === "done") {
                            setRunning(false);
                            setStatus(event.message ?? "会话已完成。");
                        }
                        if (event.type !== "tool") continue;
                        const { active } = await post<{ active: boolean }>("claim", { sessionId, id: event.id }, controller.signal);
                        if (!active) continue;
                        const reply = await runCliCanvasTool(event, projectId, controller.signal, (results) => {
                            if (controller.signal.aborted) return;
                            const lines = results.map(result => `「${result.title}」${result.message}`);
                            setEntries(previous => [...previous, { role: "agent", text: lines.join("\n") }]);
                        })
                            .then((result) => ({ result }), (error: unknown) => ({ error: cliCanvasToolError(error) }));
                        const payload = new TextEncoder().encode(JSON.stringify(reply)).byteLength > 740 * 1024
                            ? { error: "画布结果过大，请缩小节点查询范围。" } : reply;
                        await post("result", { sessionId, id: event.id, ...payload }, controller.signal).catch(() => {});
                    }
                }
            } catch (error) {
                if (controller.signal.aborted) return;
                current.current = null;
                setSession(null);
                setRunning(false);
                setStatus(error instanceof Error ? error.message : "本机助手已断开。");
            }
        };
        void connect();
        return () => {
            controller.abort();
            submitting.current?.abort();
            current.current = null;
            if (opened) void post("close", { sessionId: opened.sessionId }).catch(() => {});
        };
    }, [projectId]);

    async function send(event: FormEvent) {
        event.preventDefault();
        const connected = current.current;
        if (!connected || !canSend || running || submitting.current || !prompt.trim()) return;
        const controller = new AbortController();
        submitting.current = controller;
        const text = prompt.trim();
        setRunning(true);
        setStatus("本机助手正在处理请求…");
        setEntries((previous) => [...previous, { role: "user", text }]);
        setPrompt("");
        try {
            let creativeReference: { name: string; body: string } | undefined;
            if (skillId) {
                const response = await fetch(`/cw/skills/${encodeURIComponent(skillId)}`, { signal: controller.signal });
                if (!response.ok) throw new Error("无法读取所选技能，请重新选择。");
                const { name, body } = await response.json() as { name: string; body: string };
                creativeReference = { name, body };
            }
            await post("start", { sessionId: connected.sessionId, prompt: text, ...authorization, engine, captureImages, creativeReference }, controller.signal);
        } catch (error) {
            if (controller.signal.aborted) return;
            setRunning(false);
            setPrompt(text);
            setStatus(error instanceof Error ? error.message : "命令行启动失败。");
        } finally {
            if (submitting.current === controller) submitting.current = null;
        }
    }

    async function stop() {
        if (!session) return;
        stopCliCanvasMediaGeneration(projectId);
        if (submitting.current) {
            submitting.current.abort();
            setRunning(false);
            setStatus("已停止当前请求。");
        }
        try { await post("stop", { sessionId: session.sessionId }); }
        catch (error) { setStatus(error instanceof Error ? error.message : "停止会话失败。"); }
    }

    async function copyConfig() {
        if (!session) return;
        try {
            const { config, minutes } = await post<{ config: object; minutes: number }>("grant", { sessionId: session.sessionId, ...authorization });
            await navigator.clipboard.writeText(JSON.stringify({ mcpServers: { chongwu_canvas: config } }, null, 2));
            setStatus(`已复制本项目的 MCP 配置，有效期 ${minutes} 分钟。`);
        } catch (error) {
            setStatus(error instanceof Error ? error.message : "无法复制 MCP 配置。");
        }
    }

    async function refreshLogin() {
        setCheckingLogin(true);
        try { setLoginStatuses(await getLoginStatuses()); }
        catch { setLoginStatuses(undefined); }
        finally { setCheckingLogin(false); }
    }

    return <form onSubmit={(event) => void send(event)} className="flex min-h-0 flex-col gap-3" aria-label="本机命令行助手">
        <div className="grid grid-cols-2 gap-2">
            <label className="grid gap-1 text-xs">本机助手
                <select className="min-w-0 rounded-md border bg-background px-2 py-2 text-sm" value={engine} disabled={running} onChange={(event) => setEngine(event.target.value as Engine)}>
                    <option value="codex">Codex{session?.engines.codex === false ? "（未安装）" : ""}</option>
                    <option value="claude">Claude Code{session?.engines.claude === false ? "（未安装）" : ""}</option>
                </select>
            </label>
            <label className="grid gap-1 text-xs">画布权限
                <select className="min-w-0 rounded-md border bg-background px-2 py-2 text-sm" value={scope} disabled={running} onChange={(event) => setScope(event.target.value as Scope)}>
                    <option value="read">只读画布</option>
                    <option value="edit">读取与编辑</option>
                    <option value="generate">编辑并提交生成</option>
                </select>
            </label>
        </div>
        <div className="grid gap-1 text-xs text-muted-foreground">
            <div className="flex flex-wrap items-center justify-between gap-x-2">
                <p role="status">{checkingLogin ? "正在检查本机登录…" : selectedLogin
                    ? `${engine === "codex" ? "Codex" : "Claude Code"} ${loginLabel[selectedLogin.state]}${selectedLogin.method === "chatgpt" ? " · ChatGPT" : selectedLogin.method === "api_key" ? " · API Key" : ""}`
                    : "暂时无法读取本机登录状态。"}</p>
                <Button type="button" size="sm" variant="ghost" disabled={checkingLogin || running} onClick={() => void refreshLogin()}>重新检查</Button>
            </div>
            {engine === "codex" && selectedLogin?.state === "login_required" && <p>在本机终端运行 <code>codex login</code>，完成登录后点击重新检查。</p>}
            {engine === "codex" && selectedLogin?.state === "unavailable" && <p>在本机终端运行 <code>codex login status</code> 检查。若旧版无法读取配置，请先更新 Codex CLI。</p>}
            {engine === "codex" && selectedLogin?.state === "not_installed" && <p>安装 Codex CLI 后，在本机终端运行 <code>codex login</code>。</p>}
            <p>{scopeDescription[scope]}</p>
        </div>
        {skills.length > 0 && <label className="grid gap-1 text-xs">创作技能
            <select className="min-w-0 rounded-md border bg-background px-2 py-2 text-sm" value={skillId} disabled={running} onChange={(event) => setSkillId(event.target.value)}>
                <option value="">不使用技能</option>
                {skills.map(({ id, name }) => <option value={id} key={id}>{name}</option>)}
            </select>
        </label>}
        {scope === "generate" && <label className="grid gap-1 text-xs">视频工作流线路
            <select className="min-w-0 rounded-md border bg-background px-2 py-2 text-sm" value={videoChannel} disabled={running} onChange={(event) => setVideoChannel(event.target.value as VideoChannel | "")}>
                <option value="">由任务选择</option>
                {videoChannels.map(({ id, name }) => {
                    const available = !configuredChannels || configuredChannels.includes(id);
                    return <option value={id} key={id} disabled={!available}>{name}{available ? "" : "（未配置）"}</option>;
                })}
            </select>
            <span className="text-muted-foreground">用于分段复刻和尾帧续接。普通视频节点沿用自己的模型渠道。</span>
        </label>}
        {scope === "generate" && engine === "codex" && <label className="flex items-center gap-2 text-xs">
            <input type="checkbox" checked={captureImages} onChange={(event) => setCaptureImages(event.target.checked)} disabled={running} />
            导入本次 Codex 内置生图结果
        </label>}
        {entries.length > 0 && <div className="grid max-h-56 gap-2 overflow-auto" aria-live="polite">
            {entries.map((entry, index) => <article key={index} className="rounded-md border px-3 py-2 text-sm">
                <div className="text-xs text-muted-foreground">{entry.role === "user" ? "你" : "本机助手"}</div>
                <div className="mt-1 whitespace-pre-wrap break-words">{entry.text}</div>
            </article>)}
        </div>}
        <textarea aria-label="描述要操作的画布内容" value={prompt} onChange={(event) => setPrompt(event.target.value)} placeholder="例如，读当前画布，将剧情拆成三个分镜节点并连线。" rows={4} className="resize-y rounded-md border bg-background px-3 py-2 text-sm" />
        <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" size="sm" disabled={!canSend || running || !prompt.trim()}>发送</Button>
            {running && <Button type="button" size="sm" variant="ghost" onClick={() => void stop()}>停止</Button>}
            <Button type="button" size="sm" variant="outline" disabled={!session} onClick={() => void copyConfig()}>复制 MCP 配置</Button>
        </div>
        <p role="status" className="text-xs text-muted-foreground">{status}</p>
    </form>;
}
