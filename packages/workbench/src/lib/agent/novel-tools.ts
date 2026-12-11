import { z } from "zod";
import { nanoid } from "nanoid";
import { CanvasNodeType, NOVEL_NODE_TYPES, type CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import { getNodeSpec } from "@workbench/constant/canvas";
import { hostActions } from "@workbench/lib/canvas/host-actions";
import { createNovelWorkflowGraph, makeNovelStage, novelStages } from "@workbench/lib/canvas/novel-graph";
import { useNovelProgress } from "@workbench/lib/canvas/novel-pipeline";
import { MAX_NOVEL_SHOTS, MAX_NOVEL_SOURCE_CHARS } from "@workbench/lib/canvas/novel-script";
import { builtinPlugin } from "@workbench/lib/plugins/registry";
import { canvasFor, pluginProjectBinding } from "@workbench/lib/plugins/runtime";
import type { AgentCanvasContext } from "@workbench/stores/use-agent-store";

export const novelCanvasToolsEnabled = import.meta.env.VITE_CHONGWU_LOCAL === "1";
const coordinates = z.number().min(-100_000).max(100_000);
const instructions = z.string().max(2_000);
const nodeId = z.string().min(1).max(128);
const textProvider = z.enum(["channel", "muse", "codex"]);
const createSchema = z.object({
    text: z.string().max(MAX_NOVEL_SOURCE_CHARS).refine(value => !!value.trim()).optional(),
    sourceNodeId: nodeId.optional(),
    screenplayNodeId: nodeId.optional(),
    textProvider: textProvider.optional(),
    title: z.string().trim().min(1).max(160).optional(),
    screenplayInstructions: instructions.optional(),
    storyboardInstructions: instructions.optional(),
    shotCount: z.number().int().min(1).max(MAX_NOVEL_SHOTS).optional(),
    expanded: z.boolean().optional(),
    x: coordinates.optional(),
    y: coordinates.optional(),
}).strict().refine(({ text, sourceNodeId, screenplayNodeId }) => [text, sourceNodeId, screenplayNodeId].filter(value => value !== undefined).length < 2);
const runSchema = z.object({ nodeId, stage: z.enum(["node", "storyboard", "text", "all"]) }).strict();
const shotSchema = z.object({ nodeId, kind: z.enum(["image", "video"]) }).strict();

export type NovelToolName = keyof typeof novelToolDefinitions;
export type NovelToolRequest =
    | { tool: "canvas_create_novel_flow"; args: z.input<typeof createSchema> }
    | { tool: "canvas_run_novel_stage"; args: z.input<typeof runSchema> }
    | { tool: "canvas_run_novel_shot"; args: z.input<typeof shotSchema> };

export const novelToolDefinitions = {
    canvas_create_novel_flow: {
        description: "准备专业剧本与分镜流程。text 使用用户提供的小说正文；sourceNodeId 复用小说原文节点或从现有文本复制、连线；screenplayNodeId 复用专业剧本或从现有普通剧本文本复制、连线。三者择一。返回 sourceNodeId 或 screenplayNodeId。可以设置 shotCount 和创作要求。本工具只编辑画布，保留已存在的节点及结果。",
        schema: createSchema,
    },
    canvas_run_novel_stage: {
        description: "按用户明确要求运行专业写作或分镜。stage=node 运行指定阶段，传入小说原文时只生成改编剧本。stage=storyboard 从已有专业剧本（或分镜节点）只生成分镜，保留剧本。stage=text 从小说原文生成剧本和分镜；stage=all 还生成媒体，只在明确要求运行到视频时使用。accepted 表示已开始，用 canvas_get_state 看状态和阶段节点 ID。",
        schema: runSchema,
    },
    canvas_run_novel_shot: {
        description: "按用户明确要求，运行当前画布一张镜头卡。nodeId 使用该镜头卡的 ID，kind=image 生成分镜图片，kind=video 使用已有分镜图生成视频。可使用模型额度。accepted 表示已开始，用 canvas_get_state 查看状态。",
        schema: shotSchema,
    },
} as const;

export function readNovelRun(projectId: string) {
    const run = useNovelProgress.getState().runs[projectId];
    if (!run) return undefined;
    return { rootId: run.rootId, stageId: run.stageId, status: run.active ? "running" : run.error ? "failed" : "complete", message: run.message.slice(0, 400) };
}

export function readNovelNode(node: CanvasNodeData) {
    const data = node.metadata;
    if (node.type === NOVEL_NODE_TYPES.shot && data?.novelShotCard) return { stage: "shot", shotCard: data.novelShotCard };
    const stage = novelStages.find(stage => NOVEL_NODE_TYPES[stage] === node.type);
    if (!stage) return undefined;
    const screenplay = stage === "screenplay" ? data?.novelScreenplay : undefined;
    const content = stage === "source" || stage === "screenplay" && !screenplay ? data?.content ?? "" : undefined;
    const range = stage === "source" ? data?.novelInput : undefined;
    const selected = content?.slice(range?.start ?? 0, range?.end ?? content?.length);
    const preview = selected !== undefined && selected.length > MAX_NOVEL_SOURCE_CHARS;
    return {
        stage,
        ...(data?.novelInstructions !== undefined && { instructions: data.novelInstructions }),
        ...(data?.novelTextProvider && { textProvider: data.novelTextProvider }),
        ...(data?.novelShotCount !== undefined && { shotCount: data.novelShotCount }),
        ...(stage === "source" && data?.novelPlan && { plan: data.novelPlan }),
        ...(range && { range }),
        ...(screenplay && { screenplay }),
        ...(data?.novelShots && { shots: data.novelShots }),
        ...(selected !== undefined && { content: preview ? selected.slice(0, 240) : selected, contentTruncated: preview }),
    };
}

export async function executeNovelCanvasTool(name: NovelToolName, input: unknown, context: AgentCanvasContext, signal?: AbortSignal) {
    const scope = pluginProjectBinding;
    const { snapshot } = context;
    if (!novelCanvasToolsEnabled) throw new Error("UNKNOWN_TOOL");
    if (scope?.projectId !== snapshot.projectId) throw new Error("CANVAS_CHANGED");
    const operation = AbortSignal.any([scope.signal, context.signal, ...(signal ? [signal] : [])]);
    operation.throwIfAborted();
    const canvas = canvasFor(builtinPlugin.scope, { kind: "agent" }, undefined, scope);
    const current = canvas.getSnapshot();

    if (name === "canvas_run_novel_stage") {
        const { nodeId, stage } = runSchema.parse(input);
        const node = current.nodes.find(item => item.id === nodeId);
        if (!node) throw new Error("NODE_NOT_FOUND");
        const nodeStage = novelStages.find(item => NOVEL_NODE_TYPES[item] === node.type);
        if (stage === "storyboard") {
            if (nodeStage === "storyboard") return hostActions.nodeRunNovelStage({ nodeId, mode: "node" }, operation);
            const screenplay = nodeStage === "source" ? linkedStage(current, nodeId, "screenplay") : nodeStage === "screenplay" ? node : undefined;
            if (!screenplay?.metadata?.content?.trim()) throw new Error("NOVEL_SCREENPLAY_MISSING");
            await hostActions.nodePrepareNovelStoryboard({ nodeId: screenplay.id }, operation);
            const storyboard = linkedStage(canvas.getSnapshot(), screenplay.id, "storyboard");
            if (!storyboard) throw new Error("NOVEL_STORYBOARD_UNAVAILABLE");
            return hostActions.nodeRunNovelStage({ nodeId: storyboard.id, mode: "node" }, operation);
        }
        if (!nodeStage || (stage !== "node" && nodeStage !== "source")) throw new Error("INVALID_ARGUMENTS");
        return hostActions.nodeRunNovelStage({ nodeId, mode: stage }, operation);
    }
    if (name === "canvas_run_novel_shot") {
        const { nodeId, kind } = shotSchema.parse(input);
        const node = current.nodes.find(item => item.id === nodeId);
        if (!node) throw new Error("NODE_NOT_FOUND");
        if (node.type !== NOVEL_NODE_TYPES.shot || !node.metadata?.novelShotCard) throw new Error("INVALID_ARGUMENTS");
        return hostActions.nodeRunNovelShot({ nodeId, kind }, operation);
    }

    const args = createSchema.parse(input ?? {});
    const seedId = args.screenplayNodeId ?? args.sourceNodeId;
    const seedStage = args.screenplayNodeId ? "screenplay" : "source";
    if (seedId) {
        const seed = current.nodes.find(node => node.id === seedId);
        if (!seed) throw new Error("NODE_NOT_FOUND");
        if (seed.type === NOVEL_NODE_TYPES[seedStage]) return describeNovelEntry(snapshot.projectId, seed, seedStage);
        if (seed.type !== CanvasNodeType.Text) throw new Error("INVALID_ARGUMENTS");
        const text = seed.metadata?.content;
        if (!text?.trim()) throw new Error("NOVEL_SOURCE_EMPTY");
        const previous = linkedStage(current, seed.id, seedStage, text);
        if (previous) return describeNovelEntry(snapshot.projectId, previous, seedStage);
        const inputNode = makeNovelStage(seedStage, seed, current.nodes, {
            content: text,
            ...(seedStage === "screenplay" && { status: "success" as const }),
            novelTextProvider: args.textProvider,
            novelPlan: { screenplayInstructions: args.screenplayInstructions, storyboardInstructions: args.storyboardInstructions, shotCount: args.shotCount },
        });
        inputNode.title = args.title ?? seed.title;
        await canvas.transact([
            { type: "add_node", node: inputNode },
            { type: "connect_nodes", connection: { id: nanoid(), fromNodeId: seed.id, toNodeId: inputNode.id } },
        ], { selection: { nodeIds: [inputNode.id], connectionId: null }, signal: operation });
        await canvas.flush();
        operation.throwIfAborted();
        return describeNovelEntry(snapshot.projectId, inputNode, seedStage);
    }
    const { width, height } = getNodeSpec(NOVEL_NODE_TYPES.source);
    const right = current.nodes.reduce((edge, node) => Math.max(edge, node.position.x + node.width), 0);
    const graph = createNovelWorkflowGraph({ x: args.x ?? right + 80 + width / 2, y: args.y ?? height / 2 }, args.text, { expanded: args.expanded });
    const source = graph.nodes[0];
    if (args.title !== undefined) source.title = args.title;
    if (args.textProvider !== undefined) source.metadata = { ...source.metadata, novelTextProvider: args.textProvider };
    const { screenplayInstructions, storyboardInstructions, shotCount } = args;
    if (screenplayInstructions !== undefined || storyboardInstructions !== undefined || shotCount !== undefined) {
        source.metadata = { ...source.metadata, novelPlan: { screenplayInstructions, storyboardInstructions, shotCount } };
    }
    for (const node of graph.nodes) {
        if (node.type === NOVEL_NODE_TYPES.screenplay && screenplayInstructions !== undefined) {
            node.metadata = { ...node.metadata, novelInstructions: screenplayInstructions };
        }
        if (node.type === NOVEL_NODE_TYPES.storyboard) {
            node.metadata = {
                ...node.metadata,
                ...(storyboardInstructions !== undefined && { novelInstructions: storyboardInstructions }),
                ...(shotCount !== undefined && { novelShotCount: shotCount }),
            };
        }
    }
    await canvas.transact([
        ...graph.nodes.map(node => ({ type: "add_node" as const, node })),
        ...graph.connections.map(connection => ({ type: "connect_nodes" as const, connection })),
    ], { selection: { nodeIds: [source.id], connectionId: null }, signal: operation });
    await canvas.flush();
    operation.throwIfAborted();
    return {
        projectId: snapshot.projectId,
        sourceNodeId: source.id,
        stages: graph.nodes.map(node => ({ id: node.id, type: node.type, title: node.title, stage: novelStages.find(stage => NOVEL_NODE_TYPES[stage] === node.type) })),
    };
}

function linkedStage<T extends { id: string; type: string; metadata?: { content?: string } }>(
    graph: { nodes: readonly T[]; connections: readonly { fromNodeId: string; toNodeId: string }[] },
    parentId: string, stage: "source" | "screenplay" | "storyboard", content?: string,
) {
    const children = new Set(graph.connections.filter(edge => edge.fromNodeId === parentId).map(({ toNodeId }) => toNodeId));
    const matches = graph.nodes.filter(node => node.type === NOVEL_NODE_TYPES[stage] && children.has(node.id) && (content === undefined || node.metadata?.content === content));
    if (matches.length > 1) throw new Error("NOVEL_STAGE_AMBIGUOUS");
    return matches[0];
}

function describeNovelEntry(projectId: string, node: { id: string; type: string; title: string }, stage: "source" | "screenplay") {
    return {
        projectId,
        sourceNodeId: stage === "source" ? node.id : undefined,
        screenplayNodeId: stage === "screenplay" ? node.id : undefined,
        stages: [{ id: node.id, title: node.title, type: node.type, stage }],
    };
}
