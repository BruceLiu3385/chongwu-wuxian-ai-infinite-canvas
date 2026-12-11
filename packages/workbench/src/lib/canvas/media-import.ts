import { commitHostTransaction } from "@workbench/lib/canvas/host-transaction";
import { nanoid } from "nanoid";
import type { CanvasSnapshot, CommandContext, PluginCommand } from "@infinite-canvas/plugin-sdk";
import { canvasImportMedia, commands, nodeOpenPanel } from "@infinite-canvas/plugin-sdk/builtin";
import { CanvasNodeType, nodeMetadataSchema, type CanvasGraph, type CanvasNodeData, type Position } from "@infinite-canvas/shared/canvas/schema/canvas";
import { NODE_DEFAULT_SIZE } from "@infinite-canvas/shared/canvas/schema/node-specs";
import { PluginError } from "@infinite-canvas/shared/plugins";
import type { CanvasGenerationRequest } from "@workbench/lib/canvas/node-generation-state";
import { uploadMediaFile } from "@workbench/services/file-storage";
import { executeCommand } from "@workbench/lib/plugins/commands";
import { builtinPlugin } from "@workbench/lib/plugins/registry";
import { isAudioFile } from "./canvas-generation-helpers";
import { audioMetadata, imageMetadata, videoMetadata } from "./canvas-node-factory";
import { fitNodeSize } from "./canvas-node-size";
import type { CanvasSession } from "./canvas-session";
import { prepareImage } from "./canvas-session-media";
import { hasNovelMediaTask } from "./novel-images";
import { commitCanvasReferences, getReferenceTarget } from "./reference-insert";

type MediaImportInput = { files: File[] } & (
    | { position: Position; nodeId?: string; sourceNodeId?: never; referenceTargetId?: never; outputNodeIds?: string[]; chain?: never; outputSequence?: never }
    | { sourceNodeId: string; nodeId?: never; position?: never; referenceTargetId?: never; outputNodeIds?: string[]; chain?: boolean; outputSequence?: string[] }
    | { referenceTargetId: string; nodeId?: never; position?: never; sourceNodeId?: never; outputNodeIds?: never; chain?: never; outputSequence?: never }
);

export function registerCanvasMediaImport(session: CanvasSession, requests: Map<string, CanvasGenerationRequest>) {
    const target = (nodeId: string | undefined, context: CommandContext, reference = false) => {
        context.signal.throwIfAborted();
        if (session.signal.aborted || context.canvas?.projectId !== session.projectId) throw new PluginError("PLUGIN_PROJECT_CHANGED");
        if (nodeId !== undefined && reference) return getReferenceTarget(context.canvas.getNodes(), nodeId);
        const node = nodeId === undefined ? undefined : context.canvas.getNodes().find((item) => item.id === nodeId);
        if (nodeId !== undefined && !node) throw new PluginError("PLUGIN_NOT_FOUND");
        return node;
    };
    const contribution: PluginCommand<MediaImportInput, CanvasSnapshot> = {
        command: canvasImportMedia,
        title: "导入媒体文件",
        run: async ({ position, nodeId, sourceNodeId, referenceTargetId, files: input, outputNodeIds, chain, outputSequence }, context) => {
            const anchorId = referenceTargetId ?? sourceNodeId ?? nodeId;
            const original = target(anchorId, context, referenceTargetId !== undefined);
            const shotVideo = nodeId !== undefined && original?.type === CanvasNodeType.Video ? original.metadata?.novelOrigin : undefined;
            const wasLinked = !!shotVideo && session.getSnapshot().connections.some(edge => edge.fromNodeId === shotVideo.stageId && edge.toNodeId === nodeId);
            const checkShotVideo = () => {
                if (!shotVideo || !nodeId) return;
                const current = session.getSnapshot();
                const node = current.nodes.find(item => item.id === nodeId);
                if (node?.type !== CanvasNodeType.Video || node.metadata?.novelOrigin?.key !== shotVideo.key ||
                    (wasLinked && !current.connections.some(edge => edge.fromNodeId === shotVideo.stageId && edge.toNodeId === nodeId))) {
                    throw new Error("镜头的视频节点已改变，请重新导入。");
                }
                const request = requests.get(nodeId);
                if (hasNovelMediaTask(node) || (request && !request.controller.signal.aborted)) {
                    throw new Error("此镜头有待处理任务，请先在视频节点查看原任务。");
                }
            };
            if (shotVideo && (input.length !== 1 || !input[0].type.startsWith("video/"))) throw new Error("请选择一个视频文件作为成片。");
            checkShotVideo();
            const files = input.filter((file) => file.type.startsWith("image/") || file.type.startsWith("video/") || isAudioFile(file));
            if (!files.length) throw new PluginError("PLUGIN_NOT_FOUND");
            if (outputNodeIds && (nodeId !== undefined || outputNodeIds.length !== input.length || files.length !== input.length || files.some((file) => !file.type.startsWith("video/")))) {
                throw new PluginError("PLUGIN_OPERATION_FAILED");
            }
            const outputs = new Set(outputNodeIds);
            if (outputSequence) {
                const missing = outputSequence.filter((id) => outputs.has(id));
                if (!chain || !sourceNodeId || outputSequence.includes(sourceNodeId) || !outputNodeIds || missing.length !== outputNodeIds.length ||
                    missing.some((id, index) => id !== outputNodeIds[index])) throw new PluginError("PLUGIN_OPERATION_FAILED");
            }
            const canvas = context.canvas!;
            if (outputNodeIds && canvas.getNodes().some((node) => outputs.has(node.id))) throw new PluginError("PLUGIN_OPERATION_FAILED");
            const controller = new AbortController();
            const signal = AbortSignal.any([context.signal, session.signal, controller.signal]);
            const unsubscribe = anchorId === undefined ? undefined : session.on("document.committed", (event) => {
                if (event.removedNodeIds?.includes(anchorId) || session.getSnapshot().nodes.find((node) => node.id === anchorId)?.type !== original?.type) controller.abort(new PluginError("PLUGIN_NOT_FOUND"));
            });
            try {
                signal.throwIfAborted();
                if (nodeId !== undefined) requests.get(nodeId)?.controller.abort();
                signal.throwIfAborted();
                const results = await Promise.allSettled(files.map(async (file) => {
                    try {
                        const audio = isAudioFile(file);
                        if (!audio && file.type.startsWith("image/")) {
                            const image = await prepareImage(file, signal);
                            return { type: CanvasNodeType.Image, title: file.name, ...fitNodeSize(image.width, image.height), metadata: imageMetadata(image) };
                        }
                        const media = await uploadMediaFile(file, "media", signal);
                        if (audio) {
                            const { width, height } = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
                            return { type: CanvasNodeType.Audio, title: file.name, width, height, metadata: audioMetadata(media) };
                        }
                        return { type: CanvasNodeType.Video, title: file.name, ...fitNodeSize(media.width || 1280, media.height || 720, 420, 420), metadata: videoMetadata(media) };
                    } catch (error) {
                        controller.abort(error);
                        throw error;
                    }
                }));
                const failure = results.find((result) => result.status === "rejected");
                if (failure?.status === "rejected") throw failure.reason;
                const importedMedia = results.map((result) => (result as PromiseFulfilledResult<Omit<CanvasNodeData, "id" | "position">>).value);
                signal.throwIfAborted();
                if (referenceTargetId !== undefined) {
                    unsubscribe?.();
                    commitCanvasReferences(canvas, referenceTargetId, importedMedia.map((media) => ({ ...media, id: nanoid() })));
                    await session.flush();
                    signal.throwIfAborted();
                    return canvas.getSnapshot();
                }
                checkShotVideo();
                if (nodeId !== undefined) requests.get(nodeId)?.controller.abort();
                signal.throwIfAborted();
                const replaced = target(nodeId, context);
                const current = canvas.getSnapshot();
                if (outputNodeIds && current.nodes.some((node) => outputs.has(node.id))) throw new PluginError("PLUGIN_OPERATION_FAILED");
                const source = target(sourceNodeId, context);
                const sequenceNodes = outputSequence ? new Map(current.nodes.map((node) => [node.id, node])) : undefined;
                if (outputSequence && outputSequence.some((id) => !outputs.has(id) && sequenceNodes?.get(id)?.type !== CanvasNodeType.Video)) {
                    throw new PluginError("PLUGIN_NOT_FOUND");
                }
                const sequenceParents = outputSequence && source ? new Map(outputSequence.map((id, index) => [id, outputSequence[index - 1] || source.id])) : undefined;
                const priorOutputs = new Set(current.connections.filter(edge => edge.fromNodeId === sourceNodeId).map(edge => edge.toNodeId));
                let outputY = source && current.nodes.reduce((y, node) => priorOutputs.has(node.id) ? Math.max(y, node.position.y + node.height + 32) : y, source.position.y);
                const occupied = chain ? [...current.nodes].sort((a, b) => a.position.y - b.position.y) : [];
                let previous = source;
                const imported: CanvasNodeData[] = importedMedia.map((media, index) => {
                    if (index === 0 && replaced) {
                        const { groupId, novelOrigin, prompt, composerContent, count, model, seconds, videoMode } = replaced.metadata ?? {};
                        const shotMedia = media.type === replaced.type && novelOrigin &&
                            (media.type === CanvasNodeType.Image || media.type === CanvasNodeType.Video);
                        return {
                            ...media,
                            id: replaced.id,
                            title: shotMedia ? replaced.title : media.title,
                            position: media.type === CanvasNodeType.Image ? { ...replaced.position } : {
                                x: replaced.position.x + replaced.width / 2 - media.width / 2,
                                y: replaced.position.y + replaced.height / 2 - media.height / 2,
                            },
                            metadata: {
                                ...media.metadata, groupId,
                                ...(shotMedia && { novelOrigin: nodeMetadataSchema.shape.novelOrigin.parse(novelOrigin), prompt, composerContent, count }),
                                ...(shotMedia && media.type === CanvasNodeType.Video && { model, seconds, videoMode }),
                            },
                        };
                    }
                    if (source) {
                        const id = outputNodeIds?.[index] ?? nanoid();
                        const sequenceParent = sequenceParents?.get(id);
                        const anchor = sequenceParent ? sequenceNodes?.get(sequenceParent) : chain ? previous : source;
                        if (!anchor) throw new PluginError("PLUGIN_NOT_FOUND");
                        const x = anchor.position.x + anchor.width + 32;
                        let y = chain && anchor.id !== source.id ? anchor.position.y : outputY!;
                        if (chain) {
                            for (const node of occupied) {
                                if (y + media.height + 32 <= node.position.y) break;
                                if (node.position.x >= x + media.width + 32 || node.position.x + node.width + 32 <= x) continue;
                                y = Math.max(y, node.position.y + node.height + 32);
                            }
                        }
                        const output = { ...media, id, position: { x, y } };
                        sequenceNodes?.set(id, output);
                        previous = output;
                        outputY = output.position.y + media.height + 32;
                        return output;
                    }
                    return {
                        ...media,
                        id: outputNodeIds?.[index] ?? nanoid(),
                        position: { x: position!.x + index * 40 - media.width / 2, y: position!.y + index * 40 - media.height / 2 },
                    };
                });
                const added = replaced ? imported.slice(1) : imported;
                const links = outputSequence && sequenceParents
                    ? outputSequence.flatMap((id) => {
                        const parent = sequenceParents.get(id)!;
                        return outputs.has(parent) || outputs.has(id) ? [{ id: nanoid(), fromNodeId: parent, toNodeId: id }] : [];
                    })
                    : source ? added.map((node, index) => ({
                        id: nanoid(), fromNodeId: chain && index > 0 ? added[index - 1].id : source.id, toNodeId: node.id,
                    })) : [];
                const graph = {
                    nodes: [...current.nodes.map((node) => node.id === nodeId ? imported[0] : node), ...added],
                    connections: links.length ? [...current.connections, ...links] : current.connections,
                } as CanvasGraph;
                unsubscribe?.();
                commitHostTransaction(canvas, [{ type: "replace_graph", graph }], source ? undefined : { selection: { nodeIds: [imported[imported.length - 1].id], connectionId: null } });
                await session.flush();
                signal.throwIfAborted();
                const panel = added.findLast((node) => node.type === CanvasNodeType.Image || node.type === CanvasNodeType.Video);
                const latest = canvas.getSnapshot();
                if (!source && panel && latest.selection.nodeIds.length === 1 && latest.selection.nodeIds[0] === imported.at(-1)!.id &&
                    latest.nodes.some((node) => node.id === panel.id && node.type === panel.type && node.metadata?.storageKey === panel.metadata?.storageKey)) {
                    await executeCommand(nodeOpenPanel, { nodeId: panel.id }, { scope: context.scope, signal, session });
                }
                signal.throwIfAborted();
                return canvas.getSnapshot();
            } finally {
                unsubscribe?.();
            }
        },
    };
    return builtinPlugin.extensions.contribute(commands, { id: canvasImportMedia.id, value: contribution });
}
