import { nanoid } from "nanoid";
import type { ReadonlyCanvasNode } from "@infinite-canvas/plugin-sdk";
import { CanvasNodeType, NOVEL_NODE_TYPES, type CanvasConnection, type CanvasNodeData, type CanvasNovelShot } from "@infinite-canvas/shared/canvas/schema/canvas";
import type { CanvasDocumentOp } from "@infinite-canvas/shared/canvas/ops/apply";
import { sha256 } from "@infinite-canvas/shared/utils/sha256";
import { hasNodeMedia } from "@workbench/lib/media-source";
import type { CanvasSession } from "./canvas-session";
import { createCanvasNode } from "./canvas-node-factory";
import { hostContext } from "./host-actions";
import { readNodeResource } from "./node-registry";
import { positionNovelChild } from "./novel-graph";
import { hasNovelShotPrompt, novelShotImagePrompt, novelShotVideoPrompt } from "./novel-shot-prompts";
import { resolveNovelSeries, resolveNovelShotDesigns } from "./novel-series";

export const fingerprintNovelValue = (value: unknown) => sha256(new TextEncoder().encode(JSON.stringify(value)).buffer);

export function novelShotTitle(shot: CanvasNovelShot, index: number) {
    return `${String(index + 1).padStart(2, "0")} · ${shot.title}`;
}

export function novelChildren(session: CanvasSession, parentId: string, type?: string) {
    const { nodes, connections } = session.getSnapshot();
    const targets = new Set(connections.filter(edge => edge.fromNodeId === parentId).map(edge => edge.toNodeId));
    return nodes.filter(node => targets.has(node.id) && (!type || type === node.type));
}

export function readyNovelMedia(session: CanvasSession, node: CanvasNodeData | undefined, kind: "image" | "video") {
    if (!node) return undefined;
    const source = readNodeResource(node, "execute", hostContext(session).scope);
    return source?.kind === kind && (source.storageKey || source.url) ? source : undefined;
}

export function hasNovelMediaTask(node: ReadonlyCanvasNode) {
    const data = node.metadata;
    return !!(data?.status === "loading" || data?.webVideoSubmissionId || data?.webVideoTask || data?.tasks?.length);
}

export function isNovelPlannedVideo(node: ReadonlyCanvasNode, shotId: string) {
    const origin = node.metadata?.novelOrigin;
    return node.type === CanvasNodeType.Video && origin?.stageId === shotId && origin.key === shotId &&
        node.metadata?.status === "idle" && !hasNodeMedia(node) && !hasNovelMediaTask(node);
}

export function novelConnect(fromNodeId: string, toNodeId: string): CanvasDocumentOp {
    return { type: "connect_nodes", connection: { id: nanoid(), fromNodeId, toNodeId } };
}

export function novelDesignLinkOps(connections: readonly CanvasConnection[], shot: CanvasNodeData, designIds: string[]): CanvasDocumentOp[] {
    const previous = shot.metadata?.novelManagedDesignIds ?? [];
    const inbound = connections.filter(edge => edge.toNodeId === shot.id);
    const removed = inbound.filter(edge => previous.includes(edge.fromNodeId) && !designIds.includes(edge.fromNodeId)).map(edge => edge.id);
    const added = designIds.filter(id => !inbound.some(edge => edge.fromNodeId === id));
    const managed = [...new Set([...previous.filter(id => designIds.includes(id)), ...added])];
    if (!removed.length && !added.length && managed.length === previous.length) return [];
    return [
        ...(removed.length ? [{ type: "delete_connections" as const, ids: removed }] : []),
        ...added.map(id => novelConnect(id, shot.id)),
        { type: "update_node", id: shot.id, metadata: { novelManagedDesignIds: managed.length ? managed : undefined } },
    ];
}

export async function syncNovelShots(session: CanvasSession, storyboardId: string) {
    const before = session.getSnapshot();
    const storyboard = before.nodes.find(node => node.id === storyboardId && node.type === NOVEL_NODE_TYPES.storyboard);
    const shots = storyboard?.metadata?.novelShots;
    if (!storyboard || !shots?.length) return;
    const legacyKeys = await Promise.all(shots.map((shot, index) => fingerprintNovelValue([index, shot.title, shot.imagePrompt])));
    session.signal.throwIfAborted();
    const { nodes, connections } = session.getSnapshot();
    if (nodes.find(node => node.id === storyboardId)?.metadata?.novelShots !== shots) return;

    const active = novelChildren(session, storyboardId, NOVEL_NODE_TYPES.shot)
        .filter(node => node.metadata?.novelShotCard?.storyboardId === storyboardId);
    const legacyImages = novelChildren(session, storyboardId, NOVEL_NODE_TYPES.images);
    const legacyVideos = new Set(legacyImages.flatMap(node => novelChildren(session, node.id, NOVEL_NODE_TYPES.videos)).map(node => node.id));
    const legacyImageIds = new Set(legacyImages.map(node => node.id));
    const legacyOutputs = new Map(nodes.filter(node => node.type === CanvasNodeType.Image &&
        node.metadata?.novelOrigin && legacyImageIds.has(node.metadata.novelOrigin.stageId) &&
        connections.some(edge => edge.toNodeId === node.id && edge.fromNodeId === node.metadata?.novelOrigin?.stageId))
        .map(node => [node.metadata!.novelOrigin!.key, node]));
    const ops: CanvasDocumentOp[] = [];
    const series = resolveNovelSeries({ nodes, connections }, storyboardId);
    const kept = new Set<string>();
    const placed = [...nodes];
    function disconnect(from: string, to: string) {
        const ids = connections.filter(edge => edge.fromNodeId === from && edge.toNodeId === to).map(edge => edge.id);
        if (ids.length) ops.push({ type: "delete_connections", ids });
    }

    for (const [index, shot] of shots.entries()) {
        const card = { storyboardId, index, shot };
        let node = active.find(item => item.metadata?.novelShotCard?.index === index);
        if (node) {
            const previous = node.metadata!.novelShotCard!.shot;
            if (JSON.stringify(previous) !== JSON.stringify(shot)) {
                ops.push({ type: "update_node", id: node.id, patch: { title: novelShotTitle(shot, index) }, metadata: { novelShotCard: card } });
                for (const child of novelChildren(session, node.id)) {
                    const asset = child.metadata?.novelOrigin;
                    if (asset?.stageId !== node.id) continue;
                    const prompt = novelShotImagePrompt(shot);
                    const imageChanged = novelShotImagePrompt(asset.shot) !== prompt;
                    if (child.type === CanvasNodeType.Image && imageChanged) {
                        const otherLinks = connections.some(edge => (edge.toNodeId === child.id && edge.fromNodeId !== node.id) ||
                            (edge.fromNodeId === child.id && !nodes.some(candidate => candidate.id === edge.toNodeId && isNovelPlannedVideo(candidate, node.id))));
                        const canUpdate = !otherLinks && !readyNovelMedia(session, child, "image") && !hasNovelMediaTask(child);
                        if (canUpdate) {
                            ops.push({ type: "update_node", id: child.id, patch: { title: `${novelShotTitle(shot, index)} · 首帧` }, metadata: {
                                prompt, composerContent: prompt, status: "idle", errorDetails: undefined,
                                novelOrigin: { ...asset, index, shot },
                            } });
                        } else if (readyNovelMedia(session, child, "image")) {
                            ops.push({ type: "update_node", id: child.id, patch: { title: `${novelShotTitle(asset.shot, asset.index ?? index)} · 历史首帧` } });
                        }
                    }
                    if (child.type === CanvasNodeType.Video && (imageChanged || novelShotVideoPrompt(asset.shot) !== novelShotVideoPrompt(shot) || asset.shot.seconds !== shot.seconds)) {
                        if (isNovelPlannedVideo(child, node.id)) {
                            const prompt = novelShotVideoPrompt(shot);
                            ops.push({ type: "update_node", id: child.id, patch: { title: `${novelShotTitle(shot, index)} · 视频` }, metadata: {
                                prompt, composerContent: prompt, seconds: String(shot.seconds), novelOrigin: { ...asset, index, shot },
                            } });
                        } else if (readyNovelMedia(session, child, "video")) {
                            ops.push({ type: "update_node", id: child.id, patch: { title: `${novelShotTitle(asset.shot, asset.index ?? index)} · 历史成片` } });
                        }
                    }
                }
            }
        } else {
            node = positionNovelChild(createCanvasNode(NOVEL_NODE_TYPES.shot, storyboard.position, { novelShotCard: card }), storyboard, placed);
            node.title = novelShotTitle(shot, index);
            placed.push(node);
            ops.push({ type: "add_node", node }, novelConnect(storyboardId, node.id));
        }
        kept.add(node.id);
        if (!series?.issue) {
            const { location, props } = resolveNovelShotDesigns(series, shot, node.metadata?.novelDesignOverrides);
            const designIds = [...(location ? [location.node.id] : []), ...props.map(prop => prop.node.id)];
            ops.push(...novelDesignLinkOps(connections, node, designIds));
        }

        const image = shot.production ? undefined : legacyOutputs.get(legacyKeys[index]);
        if (!image?.metadata?.novelOrigin) continue;
        if (novelChildren(session, node.id, CanvasNodeType.Image).some(child => child.metadata?.novelOrigin?.stageId === node!.id)) continue;
        disconnect(image.metadata.novelOrigin.stageId, image.id);
        ops.push(novelConnect(node.id, image.id), { type: "update_node", id: image.id, metadata: {
            novelOrigin: { ...image.metadata.novelOrigin, stageId: node.id, index },
        } });
        for (const video of novelChildren(session, image.id, CanvasNodeType.Video)) {
            const origin = video.metadata?.novelOrigin;
            if (!origin || !legacyVideos.has(origin.stageId) || origin.shot.videoPrompt !== shot.videoPrompt || origin.shot.seconds !== shot.seconds) continue;
            if (!connections.some(edge => edge.fromNodeId === origin.stageId && edge.toNodeId === video.id)) continue;
            disconnect(origin.stageId, video.id);
            ops.push(novelConnect(node.id, video.id), { type: "update_node", id: video.id, metadata: {
                novelOrigin: { ...origin, stageId: node.id, index },
            } });
        }
    }
    for (const node of active) {
        if (kept.has(node.id)) continue;
        const otherLinks = connections.some(edge => edge.fromNodeId === node.id || (edge.toNodeId === node.id && edge.fromNodeId !== storyboardId));
        if (otherLinks) disconnect(storyboardId, node.id);
        else ops.push({ type: "delete_node", ids: [node.id] });
    }
    if (ops.length) {
        session.transact(ops, { source: { kind: "ui" } });
        await session.flush();
    }
}

export function getNovelShotImage(session: CanvasSession, shot: CanvasNodeData, seriesSignature?: string) {
    const card = shot.metadata?.novelShotCard;
    if (!card) return;
    const prompt = novelShotImagePrompt(card.shot);
    const candidates = novelChildren(session, shot.id, CanvasNodeType.Image).filter(child =>
        child.metadata?.novelOrigin?.stageId === shot.id && novelShotImagePrompt(child.metadata.novelOrigin.shot) === prompt);
    if (!seriesSignature) return candidates.findLast(child => !!readyNovelMedia(session, child, "image")) ?? candidates.at(-1);
    return candidates.findLast(child => child.metadata?.novelSeriesMedia?.signature === seriesSignature)
        ?? candidates.findLast(child => !readyNovelMedia(session, child, "image") && !hasNovelMediaTask(child));
}

export async function ensureNovelShotImage(session: CanvasSession, shot: CanvasNodeData, seriesSignature?: string) {
    const info = shot.metadata?.novelShotCard;
    if (!info || !hasNovelShotPrompt(info.shot, "image")) throw new Error("请填写这个镜头的画面或图片提示词。");
    const existing = getNovelShotImage(session, shot, seriesSignature);
    if (existing) return existing;
    const { shot: content, index } = info;
    const prompt = novelShotImagePrompt(content);
    const node = positionNovelChild(createCanvasNode(CanvasNodeType.Image, shot.position, {
        prompt, composerContent: prompt, count: 1,
        novelOrigin: { stageId: shot.id, index, key: shot.id, shot: content },
    }), shot, session.getSnapshot().nodes, shot.position.y + 46);
    node.title = novelShotTitle(content, index) + " · 首帧";
    session.transact([{ type: "add_node", node }, novelConnect(shot.id, node.id)], { source: { kind: "ui" } });
    await session.flush();
    return node;
}
