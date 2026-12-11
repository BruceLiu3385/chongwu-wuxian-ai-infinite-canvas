import { useEffect, useState, useSyncExternalStore, type FormEvent } from "react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import type { CanvasNodeContentProps, ReadonlyCanvasNode } from "@infinite-canvas/plugin-sdk";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { CanvasNodeType, WORKFLOW_NODE_TYPE, videoWorkflowSchema, type CanvasVideoWorkflow } from "@infinite-canvas/shared/canvas/schema/canvas";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { getNodeMediaResource } from "@workbench/lib/canvas/canvas-resource-references";
import { hostActions } from "@workbench/lib/canvas/host-actions";
import { readMediaBlob } from "@workbench/services/file-storage";
import { readLocalConnections } from "../../../../../../chongwu/ui/local-bindings";
import {
    getVideoHealth, getVideoJobs, openMuseVideoTask, submitVideoJob, updateVideoJob, uploadStudioMedia,
    VideoRequestError, type JobInput, type VideoJob, type VideoChannel,
} from "../../../../../../chongwu/ui/video-api";

type Request = Omit<NonNullable<CanvasVideoWorkflow["request"]>, "prompts"> & { prompts: readonly string[] };
type WorkflowStatus = { checked?: boolean; job?: VideoJob; error?: string; deliveryError?: string };
const runtime = create<{ entries: Record<string, WorkflowStatus> }>(() => ({ entries: {} }));
const running = new Set(["queued", "running", "approval"]);
const statusText = {
    queued: "排队中", running: "处理中", approval: "等待 Muse 审批",
    unknown: "结果待核对", done: "已完成", failed: "失败", cancelled: "已暂停",
};
const workflowTitle = { replica: "分段复刻", tail: "尾帧续接" };
const keyFor = (projectId: string, nodeId: string) => projectId + ":" + nodeId;
const submitting = new Set<string>();
const field = "w-full min-w-0 rounded-md border border-border bg-background px-2.5 py-1.5 text-sm text-foreground";

export function useRunningVideoWorkflowIds(projectId: string) {
    const prefix = projectId + ":";
    return runtime(useShallow(({ entries }) => new Set(Object.entries(entries).flatMap(([key, entry]) => {
        return key.startsWith(prefix) && entry.job && running.has(entry.job.status) ? [key.slice(prefix.length)] : [];
    }))));
}

function updateRuntime(key: string, patch: WorkflowStatus) {
    runtime.setState(({ entries }) => ({ entries: { ...entries, [key]: { ...entries[key], ...patch } } }));
}

function ownedRequest(node: Pick<ReadonlyCanvasNode, "id" | "metadata">, projectId: string) {
    const request = node.metadata?.videoWorkflow?.request;
    return request?.projectId === projectId && request.workflowNodeId === node.id ? request : undefined;
}

function belongsTo(job: VideoJob, request: Request) {
    const input = job.input;
    const origin = input && "canvasSource" in input ? input.canvasSource : undefined;
    return job.type === request.mode && origin?.projectId === request.projectId && origin.nodeId === request.sourceNodeId &&
        origin.workflowNodeId === request.workflowNodeId;
}

function jobInput(request: Request): JobInput {
    const common = {
        channel: request.channel, sourceId: request.mediaId,
        canvasSource: { projectId: request.projectId, nodeId: request.sourceNodeId, workflowNodeId: request.workflowNodeId },
    };
    return request.mode === "replica" ? {
        ...common, type: "replica", prompt: request.prompts[0], segmentSeconds: request.seconds,
        precise: request.precise ?? false, segmentPrompts: request.prompts.slice(1),
    } : { ...common, type: "tail", prompts: [...request.prompts], seconds: request.seconds };
}

function segmentLabels(job: VideoJob) {
    return job.outputs.map((output, index) => {
        const order = job.steps.find(step => step.output?.id === output.id)?.id.match(/-(\d+)$/)?.[1] ?? index + 1;
        return `${job.type === "replica" ? workflowTitle.replica : workflowTitle.tail} · 第 ${order} 段`;
    });
}

async function deliverOutputs(nodeId: string, job: VideoJob, signal: AbortSignal) {
    return hostActions.nodeInsertStudioOutputs({
        nodeId, outputs: job.outputs, labels: segmentLabels(job), chain: job.type === "tail",
    }, signal);
}

function rememberDelivery(session: CanvasSession, nodeId: string, request: Request, job: VideoJob) {
    session.updateDocument(graph => ({ ...graph, nodes: graph.nodes.map(node => {
        const workflow = node.metadata?.videoWorkflow;
        if (node.id !== nodeId || !workflow || ownedRequest(node, request.projectId)?.mediaId !== request.mediaId) return node;
        const delivered = [...new Set([...(workflow.delivered ?? []), ...job.outputs.map(item => item.id)])];
        return { ...node, metadata: { ...node.metadata, videoWorkflow: { ...workflow, delivered } } };
    }) }), { history: false, source: { kind: "ui" } });
    return session.flush();
}

/** Project-scoped observer, including workflow nodes outside the visible canvas. */
export function CanvasVideoWorkflowMonitor({ session }: { session: CanvasSession }) {
    useEffect(() => {
        const controller = new AbortController();
        const signal = AbortSignal.any([session.signal, controller.signal]);
        const projectId = session.projectId;
        const deliveryAttempts = new Map<string, string>();
        let polling = false;
        async function poll() {
            if (polling || signal.aborted) return;
            polling = true;
            try {
                const nodes = session.getSnapshot().nodes;
                await Promise.all(nodes.flatMap(node => {
                    const request = ownedRequest(node, projectId);
                    if (!request || node.type !== WORKFLOW_NODE_TYPE) return [];
                    const key = keyFor(projectId, node.id);
                    const entry = runtime.getState().entries[key];
                    if (entry?.job && !running.has(entry.job.status) && entry.job.outputs.every(item => node.metadata?.videoWorkflow?.delivered?.includes(item.id))) return [];
                    return [(async () => {
                        try {
                            const jobs = await getVideoJobs(signal, projectId, node.id);
                            if (signal.aborted) return;
                            const job = jobs.find(item => belongsTo(item, request));
                            if (!job && runtime.getState().entries[key]?.job) return;
                            updateRuntime(key, { job, checked: true, error: undefined });
                            if (!job?.outputs.length || job.outputs.every(item => node.metadata?.videoWorkflow?.delivered?.includes(item.id))) return;
                            const signature = job.outputs.map(item => item.id).join(",");
                            if (deliveryAttempts.get(node.id) === signature) return;
                            deliveryAttempts.set(node.id, signature);
                            try {
                                await deliverOutputs(node.id, job, signal);
                                await rememberDelivery(session, node.id, request, job);
                                updateRuntime(key, { deliveryError: undefined });
                            } catch (error) {
                                if (!signal.aborted) updateRuntime(key, { deliveryError: explain(error) });
                            }
                        } catch (error) {
                            if (!signal.aborted) updateRuntime(key, { error: explain(error) });
                        }
                    })()];
                }));
            } finally {
                polling = false;
            }
        }
        void poll();
        const timer = window.setInterval(() => void poll(), 2500);
        return () => {
            controller.abort();
            window.clearInterval(timer);
            runtime.setState(({ entries }) => ({ entries: Object.fromEntries(Object.entries(entries).filter(([key]) => !key.startsWith(projectId + ":"))) }));
        };
    }, [session]);
    return null;
}

function explain(error: unknown) {
    return error instanceof Error ? error.message : "本机视频任务暂时无法处理。";
}

async function availableChannel(channel: CanvasVideoWorkflow["channel"]): Promise<VideoChannel> {
    const health = await getVideoHealth();
    if (!health.ffmpeg) throw new Error("本机 FFmpeg 尚未就绪。");
    if (channel === "custom") {
        if (!health.provider.customConfigured) throw new Error("请先在服务中心配置自定义视频渠道。");
        return channel;
    }
    const connections = await readLocalConnections();
    if (!connections.services.muse?.online) throw new Error("请在崇伍设置中授权默认 Muse 账号。");
    return "muse";
}

export function VideoWorkflowContent({ ctx }: CanvasNodeContentProps) {
    const graph = useSyncExternalStore(ctx.subscribe, ctx.getSnapshot);
    const workflow = ctx.node.metadata?.videoWorkflow;
    const nodeId = ctx.node.id;
    const projectId = graph.projectId;
    const runtimeKey = keyFor(projectId, nodeId);
    const entry = runtime(state => state.entries[runtimeKey]);
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState("");
    const [regenerate, setRegenerate] = useState(false);
    if (!workflow) return <p className="p-4 text-muted-foreground">这个工作节点缺少配置信息。</p>;
    const request = ownedRequest(ctx.node, projectId);
    const job = request ? entry?.job : undefined;
    const prompts = workflow.prompts ?? [""];
    const title = workflowTitle[workflow.mode];
    const upstreamIds = new Set(graph.connections.filter(edge => edge.toNodeId === nodeId).map(edge => edge.fromNodeId));
    const videos = graph.nodes.filter(node => node.type === CanvasNodeType.Video && upstreamIds.has(node.id));
    const source = videos.find(item => item.id === workflow.sourceNodeId) ?? (videos.length === 1 ? videos[0] : undefined);
    const namedSource = request ? graph.nodes.find(item => item.id === request.sourceNodeId) : source;
    const downstream = graph.connections.filter(edge => edge.fromNodeId === nodeId).length;
    const editable = !request && !busy;

    async function change(patch: Partial<CanvasVideoWorkflow>) {
        const current = ctx.getNode(nodeId)?.metadata?.videoWorkflow;
        if (current && editable) await ctx.updateMetadata({ videoWorkflow: { ...videoWorkflowSchema.parse(current), ...patch } }).catch(error => setNotice(explain(error)));
    }

    function changePrompt(index: number, value: string) {
        const latest = ctx.getNode(nodeId)?.metadata?.videoWorkflow?.prompts ?? [""];
        const next = Array.from({ length: Math.max(latest.length, index + 1) }, (_, i) => i === index ? value : latest[i] ?? "");
        void change({ prompts: next });
    }

    async function start(event: FormEvent) {
        event.preventDefault();
        if (!workflow || submitting.has(runtimeKey) || job) return;
        const signal = ctx.scope.signal;
        submitting.add(runtimeKey);
        setBusy(true);
        setNotice("");
        try {
            let intent = ownedRequest(ctx.getNode(nodeId) ?? ctx.node, projectId);
            if (!intent) {
                if (!source) throw new Error("请先连入一个可播放的上游视频。");
                const media = getNodeMediaResource(source, undefined, ctx.scope, "execute");
                if (!media || media.kind !== "video") throw new Error("请先给上游视频添加可播放的素材。");
                const seconds = workflow.seconds ?? 10;
                const channel = await availableChannel(workflow.channel);
                const sourceSignal = AbortSignal.any([signal, media.signal]);
                const blob = await readMediaBlob(media.storageKey, media.url, { signal: sourceSignal });
                const imported = await uploadStudioMedia(blob, source.title || "画布视频", sourceSignal);
                sourceSignal.throwIfAborted();
                const latest = ctx.getNode(source.id);
                const currentMedia = latest && getNodeMediaResource(latest, undefined, ctx.scope, "execute");
                if (!currentMedia || currentMedia.kind !== "video" || currentMedia.storageKey !== media.storageKey || currentMedia.url !== media.url ||
                    !ctx.getConnections().some(edge => edge.fromNodeId === source.id && edge.toNodeId === nodeId)) {
                    throw new Error("上游视频已变更，请核对之后重新提交。");
                }
                intent = { projectId, workflowNodeId: nodeId, sourceNodeId: source.id, mediaId: imported.id,
                    mode: workflow.mode, channel, seconds, prompts: prompts.map(prompt => prompt.trim()), precise: workflow.precise };
                const current = ctx.getNode(nodeId)?.metadata?.videoWorkflow;
                if (!current) throw new Error("当前工作节点已移除。");
                await ctx.updateMetadata({ videoWorkflow: { ...videoWorkflowSchema.parse(current), request: { ...intent, prompts: [...intent.prompts] }, delivered: [] } });
                await ctx.plugin.canvas().flush();
            }
            signal.throwIfAborted();
            const current = ctx.getNode(nodeId);
            if (!current || ownedRequest(current, projectId)?.mediaId !== intent.mediaId) throw new Error("工作节点已更改，请核对后重新操作。");
            const created = await submitVideoJob(jobInput(intent), "workflow-" + projectId + "-" + nodeId);
            if (!belongsTo(created, intent)) throw new Error("暂时无法确认这个工作节点对应的任务。");
            updateRuntime(runtimeKey, { job: created, checked: true, error: undefined, deliveryError: undefined });
        } catch (error) {
            if (!signal.aborted) setNotice(explain(error));
        } finally {
            submitting.delete(runtimeKey);
            setBusy(false);
        }
    }

    async function act(action: "cancel" | "retry", resubmit = false) {
        if (!job || submitting.has(runtimeKey)) return;
        submitting.add(runtimeKey);
        setBusy(true);
        setNotice("");
        try {
            const updated = await updateVideoJob(job.id, action, resubmit);
            updateRuntime(runtimeKey, { job: updated, error: undefined });
            setRegenerate(false);
        } catch (error) {
            if (error instanceof VideoRequestError && error.code === "resubmit_requires_intent") setRegenerate(true);
            setNotice(explain(error));
        } finally {
            submitting.delete(runtimeKey);
            setBusy(false);
        }
    }

    const validPrompt = prompts[0].trim() && (workflow.mode === "replica" || prompts.every(prompt => prompt.trim()));
    return <form data-video-workflow={workflow.mode} data-canvas-shortcuts-ignore className="flex h-full w-full min-h-0 flex-col gap-3 overflow-auto rounded-[inherit] bg-card p-4 text-card-foreground nodrag"
        onPointerDown={event => { if ((event.target as Element).closest("button, input, select, textarea, label, details, a")) event.stopPropagation(); }}
        onMouseDown={event => { if ((event.target as Element).closest("button, input, select, textarea, label, details, a")) event.stopPropagation(); }}
        onWheel={event => event.stopPropagation()} onSubmit={event => void start(event)}>
        <div className="flex items-center justify-between gap-2">
            <h3 className="font-semibold">{title}</h3>
            <span className="text-xs text-muted-foreground">{downstream ? `${downstream} 个直接下游` : "成片将接到右侧"}</span>
        </div>
        <label className="grid gap-1 text-xs text-muted-foreground">上游视频
            {videos.length > 1 && editable ? <select aria-label="上游视频" className={field} value={source?.id ?? ""} onChange={event => void change({ sourceNodeId: event.target.value })}>
                <option value="" disabled>选择已经连入的视频</option>
                {videos.map(video => <option value={video.id} key={video.id}>{video.title || "画布视频"}</option>)}
            </select> : <span className="truncate text-sm text-foreground">{namedSource?.title || (namedSource ? "画布视频" : request ? "原上游视频已移除" : "请连接上游视频")}</span>}
        </label>
        {request ? <>
            <p role="status" className="text-sm">{job ? statusText[job.status] : entry?.checked ? "暂未确认任务回执" : "正在核对任务回执"}
                {job && ` · 已交付 ${job.outputs.length} 段`}</p>
            {job?.steps.length ? <ol className="grid gap-1.5 text-xs text-muted-foreground">
                {job.steps.map(step => <li key={step.id}>{step.message || step.kind}{step.error?.message && " · " + step.error.message}</li>)}
            </ol> : null}
            {(job?.error?.message || notice || entry?.error || entry?.deliveryError) &&
                <p role="alert" className="text-xs">{notice || entry?.deliveryError || job?.error?.message || entry?.error}</p>}
            <div className="mt-auto flex flex-wrap gap-2">
                {!job && entry?.checked && <Button type="submit" size="sm" disabled={busy}
                    title="若任务尚未受理，使用相同编号与参数继续提交">继续原提交</Button>}
                {job && running.has(job.status) && <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void act("cancel")}>暂停任务</Button>}
                {job && ["unknown", "cancelled", "failed"].includes(job.status) && !regenerate &&
                    <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void act("retry")}>恢复原任务</Button>}
                {job && regenerate && <Button type="button" size="sm" disabled={busy} onClick={() => void act("retry", true)}>确认重新生成失败片段</Button>}
                {job?.status === "approval" && (() => {
                    const id = job.steps.find(step => step.status === "approval")?.taskId;
                    return id ? <Button type="button" variant="link" size="sm" onClick={() => void openMuseVideoTask(id).catch(error => setNotice(explain(error)))}>
                        打开 Muse 原对话</Button> : null;
                })()}
                {job?.outputs.length && entry?.deliveryError ? <Button type="button" size="sm" variant="outline" disabled={busy} onClick={async () => {
                    setBusy(true);
                    try {
                        await deliverOutputs(nodeId, job, ctx.scope.signal);
                        const current = ctx.getNode(nodeId)?.metadata?.videoWorkflow;
                        if (current && ownedRequest(ctx.getNode(nodeId) ?? ctx.node, projectId)) {
                            const delivered = [...new Set([...(current.delivered ?? []), ...job.outputs.map(item => item.id)])];
                            await ctx.updateMetadata({ videoWorkflow: { ...videoWorkflowSchema.parse(current), delivered } });
                            await ctx.plugin.canvas().flush();
                        }
                        updateRuntime(runtimeKey, { deliveryError: undefined });
                    }
                    catch (error) { updateRuntime(runtimeKey, { deliveryError: explain(error) }); }
                    finally { setBusy(false); }
                }}>重新回填成片</Button> : null}
            </div>
        </> : <>
            {workflow.mode === "replica" ? <>
                <label className="grid gap-1 text-xs">复刻与修改要求
                    <textarea className={field} rows={3} value={prompts[0]} required disabled={busy} maxLength={12000}
                        onChange={event => changePrompt(0, event.target.value)} placeholder="描述要保留和要改动的部分" />
                </label>
                <details className="text-xs">
                    <summary className="cursor-pointer">逐段要求与切分</summary>
                    <label className="mt-2 flex items-center gap-2"><input type="checkbox" checked={workflow.precise ?? false} disabled={busy}
                        onChange={event => void change({ precise: event.target.checked })} />精确切分</label>
                    <label className="mt-2 grid gap-1">逐段提示词（每行对应一段）
                        <textarea className={field} rows={2} disabled={busy} value={prompts.slice(1).join("\n")}
                            onChange={event => void change({ prompts: [prompts[0], ...event.target.value.split("\n").slice(0, 60)] })} />
                    </label>
                </details>
            </> : <>
                {prompts.map((prompt, index) => <label key={index} className="grid gap-1 text-xs">第 {index + 1} 段提示词
                    <textarea className={field} rows={2} value={prompt} required disabled={busy} maxLength={12000}
                        onChange={event => changePrompt(index, event.target.value)} placeholder="描述接下来发生什么" />
                </label>)}
                <div className="flex items-center gap-2">
                    <Button type="button" size="xs" variant="outline" disabled={busy || prompts.length >= 10}
                        onClick={() => void change({ prompts: [...prompts, ""] })}>添加一段</Button>
                    {prompts.length > 1 && <Button type="button" size="xs" variant="ghost" disabled={busy}
                        onClick={() => void change({ prompts: prompts.slice(0, -1) })}>移除末段</Button>}
                </div>
            </>}
            <div className="grid grid-cols-2 gap-2">
                <label className="grid gap-1 text-xs">每段时长（秒）
                    <input className={field} type="number" min={4} max={10} value={workflow.seconds ?? 10} required disabled={busy}
                        onChange={event => {
                            const value = event.target.valueAsNumber;
                            if (Number.isInteger(value) && value >= 4 && value <= 10) void change({ seconds: value });
                        }} />
                </label>
                <label className="grid gap-1 text-xs">生成线路
                    <select className={field} value={workflow.channel === "custom" ? "custom" : "muse"} disabled={busy}
                        onChange={event => void change({ channel: event.target.value as CanvasVideoWorkflow["channel"] })}>
                        <option value="muse">崇伍 Muse</option><option value="custom">自定义渠道</option>
                    </select>
                </label>
            </div>
            {notice && <p role="alert" className="text-xs">{notice}</p>}
            <Button type="submit" size="sm" className="mt-auto self-start" disabled={busy || !source || !validPrompt}>{busy ? "正在准备任务…" : `开始${title}`}</Button>
        </>}
    </form>;
}
