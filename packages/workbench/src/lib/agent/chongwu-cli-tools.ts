import { canvasToolError } from "@infinite-canvas/shared/canvas/tools/errors";
import type { CanvasAgentOp } from "@infinite-canvas/shared/canvas/tools/types";
import { executeCanvasTool } from "@workbench/lib/agent/canvas-tools";
import { useAgentStore } from "@workbench/stores/use-agent-store";
import { CliMediaError, runCliVideoTool, type CliVideoRequest } from "./chongwu-cli-media";
import { isCanvasMediaGenerationRunning, runCanvasMediaGeneration, type CanvasMediaRunResult } from "./muse-media-run";
import type { NovelToolRequest } from "./novel-tools";

type Mode = "text" | "image" | "video" | "audio";
type NodeFields = { title?: string; text?: string; x?: number; y?: number };

export type CliToolRequest = { type: "tool"; id: string } & (
    | { tool: "canvas_get_state"; args: { nodeIds?: string[] } }
    | { tool: "canvas_get_selection"; args: Record<string, never> }
    | { tool: "canvas_list_models"; args: { capability?: Mode } }
    | { tool: "generation_get_status"; args: { nodeIds: string[] } }
    | { tool: "canvas_create_node"; args: NodeFields & { nodeType: Mode } }
    | { tool: "canvas_update_node"; args: NodeFields & { nodeId: string } }
    | { tool: "canvas_connect_nodes"; args: { fromNodeId: string; toNodeId: string } }
    | { tool: "canvas_plan_generation"; args: { mode: Mode; prompt: string; title?: string; model?: string; referenceNodeIds?: string[]; seconds?: string; size?: string; vquality?: string } }
    | { tool: "canvas_run_generation"; args: { nodeId: string; prompt?: string; mode?: Mode } }
    | { tool: "canvas_run_generation_batch"; args: { nodeIds: string[] } }
    | NovelToolRequest
    | CliVideoRequest
);

type StoredMediaResult = Omit<CanvasMediaRunResult, "state"> & { state: CanvasMediaRunResult["state"] | "queued" };
type MediaQueue = { results: Map<string, StoredMediaResult>; controller?: AbortController };
type OnMediaFinished = (results: readonly CanvasMediaRunResult[]) => void;
const mediaQueues = new WeakMap<AbortSignal, MediaQueue>();

function currentContext(projectId: string) {
    const context = useAgentStore.getState().canvasContext;
    if (context?.snapshot.projectId !== projectId) throw new Error("CANVAS_CHANGED");
    context.signal.throwIfAborted();
    return context;
}

function enqueueMedia(projectId: string, ids: string[], onFinished?: OnMediaFinished, prompt?: string) {
    const { snapshot, signal } = currentContext(projectId);
    const targets = [...new Set(ids)].map(id => {
        const node = snapshot.nodes.find(item => item.id === id);
        if (!node) throw new Error("NODE_NOT_FOUND");
        if (node.type !== "image" && node.type !== "video") throw new Error("INVALID_ARGUMENTS");
        return { nodeId: id, title: node.title };
    });
    if (!targets.length) throw new Error("INVALID_ARGUMENTS");
    const queue: MediaQueue = mediaQueues.get(signal) ?? { results: new Map() };
    if (queue.controller || isCanvasMediaGenerationRunning(projectId)) {
        return { accepted: false, message: "画布已有生成计划在运行，请先查询当前节点的状态。" };
    }
    const controller = new AbortController();
    queue.controller = controller;
    mediaQueues.set(signal, queue);
    const nodeIds = targets.map(node => node.nodeId);
    const operation = AbortSignal.any([signal, controller.signal]);
    for (const target of targets) queue.results.set(target.nodeId, { ...target, state: "queued", message: "已在画布排队。" });
    const finish = (results: CanvasMediaRunResult[]) => {
        for (const result of results) queue.results.set(result.nodeId, result);
        queue.controller = undefined;
        if (!signal.aborted) onFinished?.(results);
    };
    // The queue belongs to the active canvas after MCP acknowledges it. A normal CLI reply does not abort it.
    void runCanvasMediaGeneration({
        projectId, nodeIds, signal: operation,
        ...(prompt !== undefined && { promptOverrides: new Map([[nodeIds[0], prompt]]) }),
        onProgress: result => queue.results.set(result.nodeId, result),
    }).then(finish, () => finish(targets.map(target => ({
        ...target, state: operation.aborted ? "aborted" : "failed", message: operation.aborted ? "画布生成已停止。" : "画布未能运行此生成计划，请检查节点和线路。",
    }))));
    return { accepted: true, queuedNodeIds: nodeIds, message: "生成计划已在画布排队。请用 generation_get_status 查询提交与成品状态。" };
}

export function stopCliCanvasMediaGeneration(projectId: string) {
    const context = useAgentStore.getState().canvasContext;
    if (context?.snapshot.projectId === projectId) mediaQueues.get(context.signal)?.controller?.abort();
}

export async function runCliCanvasTool(request: CliToolRequest, projectId: string, signal: AbortSignal, onMediaFinished?: OnMediaFinished) {
    signal.throwIfAborted();
    const apply = (op: CanvasAgentOp) => executeCanvasTool("canvas_apply_ops", { ops: [op] }, projectId, signal);
    const { tool, args } = request;
    switch (tool) {
        case "canvas_get_state":
            return args.nodeIds?.length
                ? executeCanvasTool("canvas_get_nodes", { ids: args.nodeIds }, projectId, signal)
                : executeCanvasTool("canvas_get_state", {}, projectId, signal);
        case "canvas_get_selection":
            return executeCanvasTool("canvas_get_state", { selectedOnly: true }, projectId, signal);
        case "canvas_list_models":
        case "canvas_create_novel_flow":
        case "canvas_run_novel_stage":
        case "canvas_run_novel_shot":
            return executeCanvasTool(tool, args, projectId, signal);
        case "generation_get_status": {
            const context = currentContext(projectId);
            const status = await executeCanvasTool(tool, { scope: "canvas", nodeIds: args.nodeIds }, projectId, signal);
            const queue = mediaQueues.get(context.signal);
            const mediaPlan = args.nodeIds.flatMap(id => {
                const result = queue?.results.get(id);
                return result ? [{ ...result, message: result.message.slice(0, 400) }] : [];
            });
            return mediaPlan.length && status && typeof status === "object" ? { ...status, mediaPlan } : status;
        }
        case "canvas_create_node":
            return apply({
                type: "add_node", nodeType: args.nodeType, title: args.title, x: args.x, y: args.y,
                metadata: args.text === undefined ? undefined : { content: args.text },
            });
        case "canvas_update_node": {
            const snapshot = useAgentStore.getState().canvasContext?.snapshot;
            if (snapshot?.projectId !== projectId) throw new Error("CANVAS_CHANGED");
            const node = snapshot.nodes.find(({ id }) => id === args.nodeId);
            if (!node) throw new Error("NODE_NOT_FOUND");
            const position = args.x === undefined && args.y === undefined ? undefined
                : { x: args.x ?? node.position.x, y: args.y ?? node.position.y };
            return apply({
                type: "update_node", id: args.nodeId, patch: {
                    ...(args.title === undefined ? {} : { title: args.title }),
                    ...(position ? { position } : {}),
                    ...(args.text === undefined ? {} : { metadata: { content: args.text } }),
                },
            });
        }
        case "canvas_connect_nodes":
            return apply({ type: "connect_nodes", fromNodeId: args.fromNodeId, toNodeId: args.toNodeId });
        case "canvas_plan_generation":
            return executeCanvasTool("canvas_create_generation_flow", { ...args, autoRun: false }, projectId, signal);
        case "canvas_run_generation_batch":
            return enqueueMedia(projectId, args.nodeIds, onMediaFinished);
        case "canvas_run_generation": {
            const node = currentContext(projectId).snapshot.nodes.find(item => item.id === args.nodeId);
            if (!node) throw new Error("NODE_NOT_FOUND");
            if (node.type === "image" || node.type === "video") {
                if (args.mode && args.mode !== node.type) throw new Error("INVALID_ARGUMENTS");
                return enqueueMedia(projectId, [node.id], onMediaFinished, args.prompt);
            }
            return apply({ type: "run_generation", nodeId: args.nodeId, mode: args.mode, prompt: args.prompt });
        }
        default:
            return runCliVideoTool(request, projectId, signal);
    }
}

export function cliCanvasToolError(error: unknown) {
    if (error instanceof CliMediaError) return error.message;
    return canvasToolError(error).message;
}
