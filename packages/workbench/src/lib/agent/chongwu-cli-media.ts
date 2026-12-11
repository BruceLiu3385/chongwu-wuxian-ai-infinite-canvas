import { canvasImportMedia } from "@infinite-canvas/plugin-sdk/builtin";
import { readNodeResource } from "@workbench/lib/canvas/node-registry";
import { executeCommand } from "@workbench/lib/plugins/commands";
import { pluginProjectBinding } from "@workbench/lib/plugins/runtime";
import { readMediaBlob } from "@workbench/services/file-storage";
import { useAgentStore } from "@workbench/stores/use-agent-store";

type Channel = "muse" | "custom";
type Segment = { nodeId: string; segmentSeconds?: number; precise?: boolean };

export type CliVideoRequest =
    | { tool: "video_job_status"; args: { jobId: string } }
    | { tool: "video_split"; args: Segment }
    | { tool: "video_replica"; args: Segment & { prompt: string; channel?: Channel } }
    | { tool: "video_tail_continue"; args: { nodeId: string; prompts: string[]; referenceNodeIds?: string[]; seconds?: number; channel?: Channel } }
    | { tool: "video_export"; args: { nodeIds: string[] } }
    | { tool: "video_import_outputs"; args: { jobId: string; mediaIds?: string[] } };

type VideoMedia = { id: string; url: string; name: string; type: string; duration?: number };
type VideoJob = { id: string; type: string; status: string; outputs: VideoMedia[]; steps: { id: string; status: string; message?: string }[] };

export class CliMediaError extends Error {}

function getActive(projectId: string) {
    const snapshot = useAgentStore.getState().canvasContext?.snapshot;
    const scope = pluginProjectBinding;
    if (snapshot?.projectId !== projectId || scope?.projectId !== projectId) throw new Error("CANVAS_CHANGED");
    scope.signal.throwIfAborted();
    return { snapshot, scope };
}

export async function insertCliMedia(files: File[], projectId: string, signal: AbortSignal) {
    const { snapshot, scope } = getActive(projectId);
    const before = new Set(snapshot.nodes.map((node) => node.id));
    const x = snapshot.nodes.reduce((right, node) => Math.max(right, node.position.x + node.width), 0) + 250;
    const result = await executeCommand(canvasImportMedia, { files, position: { x, y: 148 } }, { scope, signal, source: { kind: "agent" } });
    return result.nodes.filter((node) => !before.has(node.id)).map(({ id, title, type }) => ({ id, title, type }));
}

async function videoRequest<T>(path: string, signal: AbortSignal, options?: RequestInit): Promise<T> {
    const response = await fetch(`/cw/video${path}`, { ...options, signal, redirect: "error" });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new CliMediaError(payload.error?.message ?? "本地视频工作台请求失败。");
    return payload;
}

function jobPath(jobId: string) {
    if (!/^[0-9a-f-]{36}$/i.test(jobId)) throw new CliMediaError("请输入视频工作台返回的任务编号。");
    return `/jobs/${jobId}`;
}

async function uploadNode(projectId: string, nodeId: string, kind: "video" | "image", signal: AbortSignal) {
    const { snapshot, scope } = getActive(projectId);
    const node = snapshot.nodes.find(({ id }) => id === nodeId);
    if (!node || node.type !== kind) throw new CliMediaError(`当前画布找不到指定的${kind === "video" ? "视频" : "图片"}节点。`);
    const resource = readNodeResource(node, "export", scope);
    if (!resource?.storageKey && !resource?.url) throw new CliMediaError("该节点暂无可用的媒体文件。");
    const blob = await readMediaBlob(resource.storageKey, resource.url, { signal });
    getActive(projectId);
    const name = node.title || (kind === "video" ? "视频" : "图片");
    const uploaded = await videoRequest<VideoMedia>(`/media?name=${encodeURIComponent(name)}`, signal, { method: "POST", body: blob });
    return uploaded.id;
}

async function createJob(projectId: string, input: object, requestId: string, signal: AbortSignal) {
    getActive(projectId);
    return videoRequest<VideoJob>("/jobs", signal, {
        method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": requestId }, body: JSON.stringify(input),
    });
}

async function importJobOutputs(job: VideoJob, mediaIds: string[] | undefined, projectId: string, signal: AbortSignal) {
    const requested = mediaIds?.length ? new Set(mediaIds) : null;
    const outputs = job.outputs.filter(({ id }) => !requested || requested.has(id));
    if (!outputs.length || requested && outputs.length !== requested.size) throw new CliMediaError("指定的任务尚无可导入的视频。");
    const imported: Awaited<ReturnType<typeof insertCliMedia>> = [];
    for (const output of outputs) {
        try {
            if (output.url !== `/cw/video/media/${output.id}` || !/^[0-9a-f-]{36}$/i.test(output.id)) throw new CliMediaError("视频结果路径无效。");
            const response = await fetch(output.url, { signal, redirect: "error" });
            if (!response.ok) throw new CliMediaError("无法读取这个视频结果。");
            const blob = await response.blob();
            imported.push(...await insertCliMedia([new File([blob], output.name, { type: output.type || blob.type })], projectId, signal));
        } catch (error) {
            if (!imported.length) throw error;
            return { imported, complete: false, message: "已导入前面的结果。其余文件暂未导入。" };
        }
    }
    return { imported, complete: true };
}

export async function runCliVideoTool(request: CliVideoRequest & { id: string }, projectId: string, signal: AbortSignal) {
    getActive(projectId);
    switch (request.tool) {
        case "video_job_status":
            return videoRequest<VideoJob>(jobPath(request.args.jobId), signal);
        case "video_import_outputs": {
            const job = await videoRequest<VideoJob>(jobPath(request.args.jobId), signal);
            return importJobOutputs(job, request.args.mediaIds, projectId, signal);
        }
        case "video_export": {
            const mediaIds: string[] = [];
            const uploaded = new Map<string, string>();
            for (const nodeId of request.args.nodeIds) {
                const id = uploaded.get(nodeId) ?? await uploadNode(projectId, nodeId, "video", signal);
                uploaded.set(nodeId, id);
                mediaIds.push(id);
            }
            return createJob(projectId, { type: "merge", mediaIds }, request.id, signal);
        }
        case "video_split": {
            const { nodeId, ...options } = request.args;
            return createJob(projectId, { type: "split", sourceId: await uploadNode(projectId, nodeId, "video", signal), ...options }, request.id, signal);
        }
        case "video_replica": {
            const { nodeId, ...options } = request.args;
            return createJob(projectId, { type: "replica", sourceId: await uploadNode(projectId, nodeId, "video", signal), ...options }, request.id, signal);
        }
        case "video_tail_continue": {
            const { nodeId, referenceNodeIds = [], ...options } = request.args;
            const sourceId = await uploadNode(projectId, nodeId, "video", signal);
            const imageIds = [];
            for (const refId of new Set(referenceNodeIds)) imageIds.push(await uploadNode(projectId, refId, "image", signal));
            return createJob(projectId, { type: "tail", sourceId, imageIds, ...options }, request.id, signal);
        }
    }
}
