import { create } from "zustand";
import { nodeGenerate } from "@infinite-canvas/plugin-sdk/builtin";
import { CanvasNodeType, NOVEL_NODE_TYPES, novelShotSchema, type CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import type { CanvasDocumentOp } from "@infinite-canvas/shared/canvas/ops/apply";
import { PluginError } from "@infinite-canvas/shared/plugins";
import { executeCommand } from "@workbench/lib/plugins/commands";
import { encodeGroupModel, findGroupModel, getModelConfigIssue, modelOptionName, resolveModelForCapability, useConfigStore } from "@workbench/stores/use-config-store";
import { requestNativeCodexImage } from "@workbench/services/api/codex-image";
import { readLocalCodex, readLocalConnections, syncLocalMuse } from "../../../../../chongwu/ui/local-bindings";
import { buildNodeGenerationInputs } from "@workbench/components/canvas/canvas-node-generation";
import type { CanvasSession } from "./canvas-session";
import { createCanvasNode, imageMetadata } from "./canvas-node-factory";
import { prepareImage } from "./canvas-session-media";
import { bindHostActions, hostContext } from "./host-actions";
import { makeNovelStage, NOVEL_STAGES, novelStages, positionNovelChild, type NovelStage } from "./novel-graph";
import { defaultNovelTextProvider, generateNovelScreenplay, generateNovelStoryboard, selectNovelText, suggestNovelCharacters, type NovelTextProvider } from "./novel-script";
import { formatNovelScreenplay } from "./novel-screenplay";
import { ensureNovelShotImage, fingerprintNovelValue as fingerprint, getNovelShotImage, hasNovelMediaTask, isNovelPlannedVideo, novelChildren, novelConnect, novelDesignLinkOps, novelShotTitle, readyNovelMedia, syncNovelShots } from "./novel-images";
import { registerCanvasNodeAsset } from "./register-canvas-asset";
import { hasNovelShotPrompt, novelShotImagePrompt, novelShotVideoPrompt } from "./novel-shot-prompts";
import { getNovelShotImageRoute } from "./novel-image-route";
import { useNovelVideoFirstFrame } from "./novel-shot-video-frame";
import { resolveNovelSeries, resolveNovelShotDesigns } from "./novel-series";
import { novelSeriesFrameIssue, novelSeriesMediaInputs, novelSeriesReadiness, novelSeriesShot, novelSeriesWritingContext } from "./novel-series-media";

type Progress = { active: boolean; message: string; stageId: string; rootId: string; generationTargetId?: string; error?: boolean; museHandoff?: boolean };
export const useNovelProgress = create<{ runs: Record<string, Progress | undefined> }>(() => ({ runs: {} }));
const owners = new Map<string, CanvasSession>();

class MuseVideoRouteUnavailable extends Error {}

function progress(projectId: string, next: Progress) {
    useNovelProgress.setState(({ runs }) => ({ runs: { ...runs, [projectId]: next } }));
}

function markNovelGenerationTarget(projectId: string, generationTargetId: string) {
    const run = useNovelProgress.getState().runs[projectId];
    if (run?.active) progress(projectId, { ...run, generationTargetId });
}

function stageOf(node: CanvasNodeData) {
    return novelStages.find(stage => NOVEL_NODE_TYPES[stage] === node.type);
}

function linked(session: CanvasSession, id: string, stage: NovelStage, direction: "upstream" | "downstream") {
    const graph = session.getSnapshot();
    const ids = new Set(graph.connections.flatMap(edge => {
        if (direction === "upstream" && edge.toNodeId === id) return [edge.fromNodeId];
        if (direction === "downstream" && edge.fromNodeId === id) return [edge.toNodeId];
        return [];
    }));
    const nodes = graph.nodes.filter(node => ids.has(node.id) && node.type === NOVEL_NODE_TYPES[stage]);
    if (nodes.length !== 1) throw new Error(`请直接连接一个${direction === "upstream" ? "上游" : "下游"}「${NOVEL_STAGES[stage]}」节点。`);
    return nodes[0];
}

function currentNode(session: CanvasSession, id: string) {
    session.signal.throwIfAborted();
    const node = session.getSnapshot().nodes.find(item => item.id === id);
    if (!node) throw new Error("这个工作节点已移除。");
    return node;
}

async function readyModel(capability: "text" | "video", preferred?: string) {
    let config = useConfigStore.getState().config;
    const labels = { text: "文本", video: "视频" };
    const label = labels[capability];
    let model = resolveModelForCapability(config, preferred, capability);
    const channel = findGroupModel(config, model)?.channel;
    const address = channel?.baseUrl && URL.canParse(channel.baseUrl) ? new URL(channel.baseUrl) : undefined;
    const museChannel = address?.origin === location.origin && /^\/cw\/(?:muse|bridge\/(?:old|new))\/v1\/?$/.test(address.pathname);
    if (capability === "video" && import.meta.env.VITE_CHONGWU_LOCAL === "1" &&
        (preferred === "cw-muse-native::muse-video" || museChannel || !model || !channel && /^muse-video(?:$|[-_ ])/i.test(modelOptionName(model)))) {
        const status = await readLocalConnections().catch(() => undefined);
        if (!status?.services.muse?.online) {
            throw new MuseVideoRouteUnavailable(status
                ? "请在崇伍「设置 → 渠道 → Muse 账号」授权默认账号。这个镜头尚未提交。"
                : "画布暂时无法连接崇伍的本机服务。这个镜头尚未提交。");
        }
        model = encodeGroupModel("cw-muse-native", "muse-video");
        if (!findGroupModel(config, model)?.model) {
            await syncLocalMuse(status);
            config = useConfigStore.getState().config;
        }
    } else if (museChannel) {
        const action = "请在「小说原文」选择本机 Codex 或已配置的文本渠道。";
        throw new Error(`${label}模型需要重新选择。${action}`);
    }
    const issue = getModelConfigIssue(config, model);
    if (issue) throw new Error(`${label}模型未就绪。${issue.message}`);
    return model;
}

async function commit(session: CanvasSession, ops: CanvasDocumentOp[]) {
    session.transact(ops, { source: { kind: "ui" } });
    await session.flush();
}

function excerpt(source: CanvasNodeData) {
    const range = source.metadata?.novelInput;
    return selectNovelText(source.metadata?.content ?? "", range?.start, range?.end);
}

function seriesWritingContext(session: CanvasSession, nodeId: string) {
    const context = resolveNovelSeries(session.getSnapshot(), nodeId);
    const issue = novelSeriesReadiness(context);
    if (issue) throw new Error(issue);
    return context?.series ? novelSeriesWritingContext(context) : undefined;
}

async function writeScript(session: CanvasSession, node: CanvasNodeData, source: CanvasNodeData, provider: NovelTextProvider, reuse: boolean) {
    const text = excerpt(source);
    const instructions = node.metadata?.novelInstructions;
    const existingContent = node.metadata?.content;
    const series = seriesWritingContext(session, node.id);
    const signature = await fingerprint(series ? [text, instructions, series] : [text, instructions]);
    if (reuse && existingContent?.trim() && (node.metadata?.novelSignature === signature || !series && !node.metadata?.novelSignature)) return;
    const model = provider === "channel" ? await readyModel("text") : undefined;
    markNovelGenerationTarget(session.projectId, node.id);
    const screenplay = await generateNovelScreenplay(text, { provider, model, instructions, series, signal: session.signal });
    const latest = currentNode(session, node.id).metadata;
    if (excerpt(linked(session, node.id, "source", "upstream")) !== text || latest?.novelInstructions !== instructions || latest?.content !== existingContent ||
        JSON.stringify(seriesWritingContext(session, node.id)) !== JSON.stringify(series)) {
        throw new Error("生成期间原文、改编要求或剧本已更改。请核对后再生成。");
    }
    await commit(session, [{ type: "update_node", id: node.id, metadata: {
        content: formatNovelScreenplay(screenplay), novelScreenplay: screenplay, novelSignature: signature,
    } }]);
}

async function writeStoryboard(session: CanvasSession, node: CanvasNodeData, screenplay: CanvasNodeData, provider: NovelTextProvider, reuse: boolean) {
    const text = screenplay.metadata?.content?.trim();
    if (!text) throw new Error("请先生成或填写上游剧本。");
    const instructions = node.metadata?.novelInstructions;
    const shotCount = node.metadata?.novelShotCount ?? 4;
    const series = seriesWritingContext(session, node.id);
    const signature = await fingerprint(series ? [text, instructions, shotCount, series] : [text, instructions, shotCount]);
    if (reuse && node.metadata?.novelShots?.length && node.metadata.novelSignature === signature) {
        await syncNovelShots(session, node.id);
        return;
    }
    const model = provider === "channel" ? await readyModel("text") : undefined;
    markNovelGenerationTarget(session.projectId, node.id);
    const shots = await generateNovelStoryboard(text, { provider, model, instructions, shotCount, series, signal: session.signal });
    const latest = currentNode(session, node.id);
    if (linked(session, node.id, "screenplay", "upstream").metadata?.content?.trim() !== text ||
        latest.metadata?.novelInstructions !== instructions || (latest.metadata?.novelShotCount ?? 4) !== shotCount ||
        JSON.stringify(seriesWritingContext(session, node.id)) !== JSON.stringify(series)) {
        throw new Error("剧本或分镜要求已更改，请重新生成。");
    }
    await commit(session, [{ type: "update_node", id: node.id, metadata: { novelShots: shots, novelSignature: signature } }]);
    await syncNovelShots(session, node.id);
}

function shotsFrom(storyboard: CanvasNodeData) {
    const shots = storyboard.metadata?.novelShots;
    if (!shots?.length || shots.some(shot => !hasNovelShotPrompt(shot, "image") || !hasNovelShotPrompt(shot, "video"))) throw new Error("请先生成分镜，并填写每个镜头的画面或媒体提示词。");
    if (storyboard.metadata?.novelShotCount !== undefined && storyboard.metadata.novelShotCount !== shots.length) {
        throw new Error(`镜头数设为 ${storyboard.metadata.novelShotCount}，当前生成了 ${shots.length} 个。请先重新生成分镜。`);
    }
    return shots;
}

async function fillCodexImage(session: CanvasSession, output: CanvasNodeData, prompt: string) {
    const signal = session.signal;
    markNovelGenerationTarget(session.projectId, output.id);
    const image = await prepareImage(await requestNativeCodexImage(prompt, signal), signal);
    const latest = currentNode(session, output.id);
    if (latest.type !== CanvasNodeType.Image || latest.metadata?.novelOrigin?.key !== output.metadata?.novelOrigin?.key ||
        readyNovelMedia(session, latest, "image")) throw new Error("分镜图片节点已更改，请查看当前节点。");
    await commit(session, [{ type: "update_node", id: output.id, metadata: { ...imageMetadata(image), errorDetails: undefined } }]);
    registerCanvasNodeAsset(currentNode(session, output.id), "生成");
}

type MediaKind = "image" | "video";

function ensureShotOwner(session: CanvasSession, id: string) {
    const node = currentNode(session, id);
    const card = node.metadata?.novelShotCard;
    if (node.type !== NOVEL_NODE_TYPES.shot || !card) throw new Error("请选择一个由分镜脚本展开的镜头。");
    const board = linked(session, node.id, "storyboard", "upstream");
    if (board.id !== card.storyboardId || !board.metadata?.novelShots?.[card.index]) throw new Error("这个镜头已经脱离当前分镜。");
    return { node, card, board };
}

function legacyStages(session: CanvasSession, boardId: string) {
    const imageStages = novelChildren(session, boardId, NOVEL_NODE_TYPES.images);
    const image = imageStages.length === 1 ? imageStages[0] : undefined;
    const videoStages = image ? novelChildren(session, image.id, NOVEL_NODE_TYPES.videos) : [];
    return { image, video: videoStages.length === 1 ? videoStages[0] : undefined };
}

function shotIdentityReferences(session: CanvasSession, shotId: string, frameId?: string) {
    const { nodes, connections } = session.getSnapshot();
    const sources = new Set(connections.filter(edge => edge.toNodeId === shotId).map(edge => edge.fromNodeId));
    return nodes.flatMap(node => {
        if (node.type !== CanvasNodeType.Image || node.id === frameId || !sources.has(node.id)) return [];
        const image = readyNovelMedia(session, node, "image");
        const key = image?.storageKey || image?.url;
        return key ? [{ id: node.id, key, title: node.title }] : [];
    });
}

function shotVideoSource(session: CanvasSession, node: CanvasNodeData) {
    const image = getNovelShotImage(session, node);
    const frame = readyNovelMedia(session, image, "image");
    const frameKey = frame?.storageKey || frame?.url;
    const lookup = novelSeriesShot(session.getSnapshot(), node, hostContext(session).scope, "execute");
    if (lookup?.issue) throw new Error(lookup.issue);
    const series = lookup?.context ? lookup : undefined;
    const identity = series?.references ?? shotIdentityReferences(session, node.id, image?.id);
    return { image: frameKey ? image : undefined, frameKey, identity, series };
}

async function shotVideoTarget(session: CanvasSession, { node, card }: ReturnType<typeof ensureShotOwner>) {
    const { index, shot } = card;
    const source = shotVideoSource(session, node);
    const { frameKey, identity } = source;
    if (!frameKey && !identity.length) throw new Error("请先上传镜头首帧，或连接有素材的人物参考图。");
    const referenceOnly = !frameKey;
    const prompt = novelShotVideoPrompt(shot, referenceOnly && !source.series ? identity : [], true, referenceOnly,
        Boolean(source.series?.location || source.series?.props.length));
    const inputs = [frameKey, prompt, shot.seconds];
    const frame = source.image && frameKey ? { id: source.image.id, key: frameKey } : undefined;
    const key = await fingerprint(source.series ? novelSeriesMediaInputs(source.series, prompt, "", frame)
        : referenceOnly ? ["reference", prompt, shot.seconds, identity]
        : identity.length ? [...inputs, identity.map(({ id, key }) => ({ id, key }))] : inputs);
    const legacyKey = !source.series && !referenceOnly && !identity.length ? await fingerprint([await fingerprint([index, shot.title, shot.imagePrompt]), ...inputs]) : undefined;
    const outputs = novelChildren(session, node.id, CanvasNodeType.Video).filter(item => item.metadata?.novelOrigin?.stageId === node.id);
    let output = outputs.find(item => item.metadata?.novelOrigin?.key === key || (legacyKey && item.metadata?.novelOrigin?.key === legacyKey));
    const composerModel = "cw-muse-native::muse-video";
    const composerOutput = !output && source.series && outputs.find(item => item.metadata?.novelOrigin?.key === node.id &&
        item.metadata.model === composerModel && item.metadata.novelSeriesMedia?.signature);
    if (source.series && composerOutput) {
        const signature = await fingerprint(novelSeriesMediaInputs(source.series, prompt, composerModel, frame));
        if (composerOutput.metadata?.novelSeriesMedia?.signature === signature) output = composerOutput;
    }
    return { ...source, key, prompt, referenceOnly, outputs, output };
}

async function createShotVideo(session: CanvasSession, { node, card }: ReturnType<typeof ensureShotOwner>,
    target: Awaited<ReturnType<typeof shotVideoTarget>>, model?: string) {
    const { index, shot } = card;
    const latest = ensureShotOwner(session, node.id);
    const source = shotVideoSource(session, latest.node);
    if (latest.card !== card || source.image?.id !== target.image?.id || source.frameKey !== target.frameKey ||
        JSON.stringify(source.identity) !== JSON.stringify(target.identity)) {
        throw new Error("镜头、首帧或人物参考已改变，请重试。");
    }
    const graph = session.getSnapshot();
    const anchor = target.image ?? node;
    // A planned clip already has downstream links. Bind the first job to that node when it is still empty.
    const planned = novelChildren(session, node.id, CanvasNodeType.Video).find(output => isNovelPlannedVideo(output, node.id));
    const title = novelShotTitle(shot, index) + " · 视频";
    const metadata: NonNullable<CanvasNodeData["metadata"]> = {
        model: model ?? planned?.metadata?.model, prompt: target.prompt, composerContent: target.prompt, count: 1,
        videoMode: target.referenceOnly ? "reference" : target.identity.length ? "first_ref" : "frames", seconds: String(shot.seconds),
        ...(target.referenceOnly && shot.production && (shot.production.narration.trim() || shot.production.dialogue.some(line => line.text.trim())) && { generateAudio: "true" }),
        novelOrigin: { stageId: node.id, key: target.key, index, shot },
    };
    const child = planned ?? positionNovelChild(createCanvasNode(CanvasNodeType.Video, anchor.position, metadata), anchor, graph.nodes);
    const inputs = new Set([node.id, ...target.identity.map(reference => reference.id)]);
    if (target.image) inputs.add(target.image.id);
    const inbound = graph.connections.filter(edge => edge.toNodeId === child.id);
    const linked = new Set(inbound.map(edge => edge.fromNodeId));
    const priorFrames = new Set(graph.nodes.filter(item => item.type === CanvasNodeType.Image && item.metadata?.novelOrigin?.stageId === node.id).map(item => item.id));
    const outdated = inbound.filter(edge => priorFrames.has(edge.fromNodeId) && !inputs.has(edge.fromNodeId)).map(edge => edge.id);
    await commit(session, [
        planned ? { type: "update_node", id: child.id, patch: { title }, metadata }
            : { type: "add_node", node: { ...child, title } },
        ...(outdated.length ? [{ type: "delete_connections" as const, ids: outdated }] : []),
        ...[...inputs].filter(id => !linked.has(id)).map(id => novelConnect(id, child.id)),
    ]);
    return currentNode(session, child.id);
}

async function generateShotMedia(session: CanvasSession, nodeId: string, kind: MediaKind, rootId: string, stage?: CanvasNodeData) {
    const owner = ensureShotOwner(session, nodeId);
    const { node, card, board } = owner;
    shotsFrom(board);
    const { index, shot } = card;
    const label = kind === "image" ? "分镜图" : "视频";
    if (!hasNovelShotPrompt(shot, kind)) throw new Error(`请填写镜头 ${index + 1} 的画面或${label}提示词。`);
    const legacy = legacyStages(session, board.id);
    const videoTarget = kind === "video" ? await shotVideoTarget(session, owner) : undefined;
    if (videoTarget?.series) {
        const issue = await novelSeriesFrameIssue(videoTarget.series, videoTarget.image, card);
        if (issue) throw new Error(issue);
    }
    const seriesShot = kind === "image" ? novelSeriesShot(session.getSnapshot(), node, hostContext(session).scope, "execute") : undefined;
    if (seriesShot?.issue) throw new Error(seriesShot.issue);
    const series = seriesShot?.context ? seriesShot : undefined;
    const imagePrompt = novelShotImagePrompt(shot);
    let output = videoTarget ? videoTarget.output : getNovelShotImage(session, node);
    if (!series && output && readyNovelMedia(session, output, kind)) return;
    if (!output && videoTarget?.outputs.some(hasNovelMediaTask)) throw new Error("此镜头有待处理任务，请先在视频节点查看原任务。");
    if (!series && output && hasNovelMediaTask(output)) throw new Error(`「${output.title}」已有任务，请在结果节点查看或恢复原任务。`);
    if (kind === "video" && output?.metadata?.status === "error" &&
        !(output.metadata.model === "cw-muse-native::muse-video" && output.metadata.errorDetails?.includes("画布未提交任务。"))) {
        throw new Error(`请先在「${output.title}」处理上一次错误。`);
    }
    const referenceImages = kind === "image" ? series?.references ?? shotIdentityReferences(session, node.id, output?.id) : [];
    const graph = session.getSnapshot();
    const outputInputs = kind === "image" && output
        ? buildNodeGenerationInputs(output.id, graph.nodes, graph.connections, "execute", hostContext(session).scope) : [];
    const hasReferences = referenceImages.length > 0 || output?.metadata?.references?.some(reference => reference.kind === "image") || outputInputs.some(input => input.type === "image" ||
        (input.type === "group" && input.children.some(resource => resource.type === "image")));
    const imageRoute = kind === "image" ? getNovelShotImageRoute(useConfigStore.getState().config,
        series ? { novelImageModel: series.context.settings.imageModel, novelImageProvider: "channel" } : node.metadata, board.metadata,
        stage?.metadata ?? legacy.image?.metadata, series ? !!referenceImages.length : hasReferences) : undefined;
    if (imageRoute?.issue) throw new Error(imageRoute.issue);
    const seriesSignature = series && imageRoute ? await fingerprint(novelSeriesMediaInputs(series, imagePrompt, imageRoute.model)) : undefined;
    if (seriesSignature) {
        output = getNovelShotImage(session, node, seriesSignature);
        if (output && readyNovelMedia(session, output, "image")) return;
        if (novelChildren(session, node.id, CanvasNodeType.Image).some(hasNovelMediaTask)) {
            throw new Error("此镜头已有首帧生成任务，请先查看原任务。");
        }
    }
    const useCodex = !series && imageRoute?.provider === "codex";
    if (useCodex) {
        const status = await readLocalCodex().catch(() => undefined);
        session.signal.throwIfAborted();
        if (status?.state !== "ready" || status.method !== "chatgpt") {
            throw new Error("本机 Codex 生图未就绪。请在 Agent → MCP 确认 Codex 已用 ChatGPT 登录，或在镜头选择其他图片模型。");
        }
    }
    const preferred = videoTarget?.referenceOnly || videoTarget?.series && videoTarget.identity.length ? "cw-muse-native::muse-video"
        : stage?.metadata?.model ?? board.metadata?.novelVideoModel ?? legacy.video?.metadata?.model;
    const model = imageRoute?.model ?? await readyModel("video", preferred);
    if (videoTarget?.identity.length && model !== "cw-muse-native::muse-video") {
        throw new Error("请为带系列素材参考的镜头选择崇伍 Muse 视频模型。");
    }
    if (JSON.stringify(ensureShotOwner(session, nodeId).card.shot) !== JSON.stringify(shot)) throw new Error("镜头内容已改变，请重新提交。");
    if (kind === "image" && !output) output = await ensureNovelShotImage(session, node, seriesSignature);
    if (videoTarget && !output) output = await createShotVideo(session, owner, videoTarget, model);
    if (!output) throw new Error(`这个镜头的${label}节点暂不可用。`);
    const linkedInputs = new Set(session.getSnapshot().connections.filter(edge => edge.toNodeId === output.id).map(edge => edge.fromNodeId));
    const imageLinks = series ? [] : referenceImages.filter(reference => !linkedInputs.has(reference.id)).map(reference => novelConnect(reference.id, output.id));
    const defaultImageCount = kind === "image" && !output.metadata?.count;
    if (output.metadata?.model !== model || imageLinks.length || defaultImageCount) {
        await commit(session, [{
            type: "update_node", id: output.id, metadata: { model, ...(defaultImageCount && { count: 1 }) },
        }, ...imageLinks]);
    }
    progress(session.projectId, { active: true, stageId: nodeId, rootId, message: `镜头 ${index + 1} · 正在生成${label}` });
    const context = hostContext(session);
    const prompt = videoTarget?.prompt ?? imagePrompt;
    let requestError: string | undefined;
    try {
        if (useCodex) await fillCodexImage(session, output, prompt);
        else await executeCommand(nodeGenerate, {
            nodeId: output.id, mode: kind, prompt, openPanel: false,
        }, { scope: context.scope, session, signal: context.signal });
    } catch (error) {
        session.signal.throwIfAborted();
        const cause = error instanceof PluginError && error.cause instanceof Error ? error.cause : error;
        if (cause instanceof Error) requestError = cause.message;
    }
    const result = currentNode(session, output.id);
    if (!readyNovelMedia(session, result, kind)) {
        const detail = result.metadata?.errorDetails?.trim() || requestError;
        const name = model ? modelOptionName(model) : "本机 Codex 生图";
        const message = `第 ${index + 1} 个镜头「${shot.title}」没有返回${label}。当前模型：${name}。请在结果节点查看状态。`;
        if (useCodex) await commit(session, [{ type: "update_node", id: output.id, metadata: { status: "error", errorDetails: detail || message } }]);
        throw new Error(detail && !detail.startsWith("插件操作未完成") ? `${message}\n${detail}` : message);
    }
    await session.flush();
}

async function runShotBatch(session: CanvasSession, board: CanvasNodeData, kind: MediaKind, rootId: string, legacyStage?: CanvasNodeData) {
    shotsFrom(board);
    await syncNovelShots(session, board.id);
    const nodes = novelChildren(session, board.id, NOVEL_NODE_TYPES.shot)
        .filter(node => node.metadata?.novelShotCard?.storyboardId === board.id)
        .sort((a, b) => a.metadata!.novelShotCard!.index - b.metadata!.novelShotCard!.index);
    if (!nodes.length) throw new Error("还没有可用的镜头节点。");
    if (kind === "video" && !nodes.some(node => readyNovelMedia(session, getNovelShotImage(session, node), "image"))) {
        throw new Error("请先为至少一个镜头生成或上传首帧。");
    }
    const graph = session.getSnapshot();
    const scope = hostContext(session).scope;
    for (const node of nodes) {
        const frame = kind === "video" ? getNovelShotImage(session, node) : undefined;
        if (kind === "video" && !readyNovelMedia(session, frame, "image")) continue;
        const series = novelSeriesShot(graph, node, scope, "execute");
        const issue = series?.issue ?? (series?.context && frame
            ? await novelSeriesFrameIssue(series, frame, node.metadata?.novelShotCard) : undefined);
        if (issue) throw new Error(`${node.title}：${issue}`);
    }
    for (const node of nodes) {
        if (kind === "video" && !readyNovelMedia(session, getNovelShotImage(session, node), "image")) continue;
        await generateShotMedia(session, node.id, kind, rootId, legacyStage);
    }
    return kind === "video" && nodes.some(node => !readyNovelMedia(session, getNovelShotImage(session, node), "image"))
        ? "已处理有首帧的镜头。其余镜头可在补好首帧后继续。" : undefined;
}

async function ensureStage(session: CanvasSession, parent: CanvasNodeData, stage: "screenplay" | "storyboard") {
    const nodes = novelChildren(session, parent.id, NOVEL_NODE_TYPES[stage]);
    if (nodes.length > 1) throw new Error(`请只连接一个下游「${NOVEL_STAGES[stage]}」节点。`);
    if (nodes[0]) return nodes[0];
    const graph = session.getSnapshot();
    const upstream = new Set(graph.connections.filter(edge => edge.toNodeId === parent.id).map(edge => edge.fromNodeId));
    const source = stage === "screenplay" ? parent : graph.nodes.find(node => upstream.has(node.id) && node.type === NOVEL_NODE_TYPES.source);
    const plan = source?.metadata?.novelPlan ?? parent.metadata?.novelPlan;
    const node = makeNovelStage(stage, parent, session.getSnapshot().nodes, stage === "screenplay"
        ? { novelInstructions: plan?.screenplayInstructions }
        : { novelInstructions: plan?.storyboardInstructions, novelShotCount: plan?.shotCount });
    await commit(session, [{ type: "add_node", node }, novelConnect(parent.id, node.id)]);
    return currentNode(session, node.id);
}

export function registerNovelStageAction(session: CanvasSession) {
    const { projectId, signal } = session;
    function kickoff(contextProject: string | undefined, nodeId: string, work: (step: (id: string, message: string) => void) => Promise<string | undefined>) {
        if (contextProject !== projectId) throw new Error("当前画布已切换。");
        if (owners.has(projectId)) throw new Error("当前项目已有小说流程正在运行。");
        currentNode(session, nodeId);
        owners.set(projectId, session);
        let current = nodeId;
        function step(id: string, message: string) {
            current = id;
            progress(projectId, { active: true, stageId: id, rootId: nodeId, message });
        }
        step(nodeId, "已开始处理");
        void (async () => {
            try {
                const message = await work(step);
                if (!signal.aborted) progress(projectId, { active: false, stageId: current, rootId: nodeId, message: message ?? "已完成，结果已保存到画布。" });
            } catch (error) {
                if (!signal.aborted) {
                    const active = useNovelProgress.getState().runs[projectId]?.stageId ?? current;
                    progress(projectId, {
                        active: false, stageId: active, rootId: nodeId, error: true,
                        message: error instanceof Error ? error.message : "流程暂时无法完成。",
                        museHandoff: error instanceof MuseVideoRouteUnavailable,
                    });
                }
            } finally {
                if (owners.get(projectId) === session) owners.delete(projectId);
            }
        })();
        return { accepted: true as const, nodeId };
    }
    const dispose = bindHostActions(session, {
        async nodeSuggestNovelCast({ nodeId }, command) {
            if (command.canvas?.projectId !== projectId || owners.has(projectId)) throw new Error("请等当前小说任务结束后再识别角色。");
            const source = currentNode(session, nodeId);
            if (source.type !== NOVEL_NODE_TYPES.source) throw new Error("请选择有小说原文的章节。");
            const context = resolveNovelSeries(session.getSnapshot(), nodeId);
            if (!context?.series) throw new Error(context?.issue ?? "请先把小说原文连接到系列设定。");
            const text = excerpt(source);
            const series = novelSeriesWritingContext(context, true);
            const provider = source.metadata?.novelTextProvider ?? defaultNovelTextProvider;
            owners.set(projectId, session);
            try {
                const model = provider === "channel" ? await readyModel("text") : undefined;
                const result = await suggestNovelCharacters(text, { provider, model, series, signal: command.signal });
                const latest = resolveNovelSeries(session.getSnapshot(), nodeId);
                if (!latest?.series || excerpt(currentNode(session, nodeId)) !== text ||
                    JSON.stringify(novelSeriesWritingContext(latest, true)) !== JSON.stringify(series)) {
                    throw new Error("原文或角色设定已改变，请重新识别本集角色。");
                }
                return { existingCharacterIds: result.existingCharacterIds, suggestedCharacters: result.suggestions };
            } finally {
                if (owners.get(projectId) === session) owners.delete(projectId);
            }
        },
        async nodePrepareNovelImages({ nodeId }) {
            if (owners.has(projectId)) return;
            const node = currentNode(session, nodeId);
            const board = node.type === NOVEL_NODE_TYPES.storyboard ? node : linked(session, nodeId, "storyboard", "upstream");
            await syncNovelShots(session, board.id);
        },
        async nodePrepareNovelStoryboard({ nodeId }) {
            const node = currentNode(session, nodeId);
            if (node.type !== NOVEL_NODE_TYPES.screenplay || !node.metadata?.content?.trim() || owners.has(projectId)) return;
            await ensureStage(session, node, "storyboard");
        },
        async nodePrepareNovelShotImage({ nodeId }) {
            const { node } = ensureShotOwner(session, nodeId);
            return { imageNodeId: (await ensureNovelShotImage(session, node)).id };
        },
        async nodeUseNovelVideoFirstFrame({ nodeId, videoNodeId }, context) {
            if (context.canvas?.projectId !== projectId) throw new Error("当前画布已切换。");
            if (owners.has(projectId)) throw new Error("请等当前小说任务结束后再提取首帧。");
            owners.set(projectId, session);
            try {
                return await useNovelVideoFirstFrame(session, () => ensureShotOwner(session, nodeId).node, videoNodeId, context.signal);
            } finally {
                if (owners.get(projectId) === session) owners.delete(projectId);
            }
        },
        async nodePrepareNovelShotVideo({ nodeId }) {
            if (owners.has(projectId)) throw new Error("请等当前生成结束后再导入成片。");
            const owner = ensureShotOwner(session, nodeId);
            const target = await shotVideoTarget(session, owner);
            if (owners.has(projectId) || target.outputs.some(hasNovelMediaTask)) {
                throw new Error("此镜头有待处理任务，请先在视频节点查看原任务。");
            }
            if (ensureShotOwner(session, nodeId).card !== owner.card) throw new Error("镜头已改变，请重新导入。");
            return { videoNodeId: (target.output ?? await createShotVideo(session, owner, target, target.referenceOnly ? "cw-muse-native::muse-video" : undefined)).id };
        },
        async nodeEditNovelShot({ nodeId, patch }) {
            if (owners.has(projectId)) throw new Error("请等当前生成完成后再编辑镜头。");
            const { card, board } = ensureShotOwner(session, nodeId);
            const shots = board.metadata!.novelShots!;
            const shot = novelShotSchema.parse({ ...shots[card.index], ...patch });
            await commit(session, [{ type: "update_node", id: board.id, metadata: {
                novelShots: shots.map((value, index) => index === card.index ? shot : value),
            } }]);
            await syncNovelShots(session, board.id);
        },
        async nodeSetNovelShotDesigns({ nodeId, designs }) {
            if (owners.has(projectId)) throw new Error("请等当前生成完成后再修改场景或道具。");
            const { node, card } = ensureShotOwner(session, nodeId);
            const graph = session.getSnapshot();
            const context = resolveNovelSeries(graph, node.id);
            if (!context?.series) throw new Error(context?.issue || "请先把本集连到系列设定。");
            const selection = resolveNovelShotDesigns(context, card.shot, designs);
            if (designs && (selection.unresolvedLocation || selection.unresolvedProps.length)) throw new Error("请选择本系列的场景和道具。");
            const ids = [...(selection.location ? [selection.location.node.id] : []), ...selection.props.map(prop => prop.node.id)];
            await commit(session, [{ type: "update_node", id: node.id, metadata: { novelDesignOverrides: designs } },
                ...novelDesignLinkOps(graph.connections, node, ids)]);
        },
        nodeRunNovelShot({ nodeId, kind }, context) {
            return kickoff(context.canvas?.projectId, nodeId, async () => {
                await generateShotMedia(session, nodeId, kind, nodeId);
                return undefined;
            });
        },
        nodeRunNovelBatch({ nodeId, kind }, context) {
            return kickoff(context.canvas?.projectId, nodeId, () => runShotBatch(session, currentNode(session, nodeId), kind, nodeId));
        },
        nodeRunNovelStage({ nodeId, mode }, context) {
            return kickoff(context.canvas?.projectId, nodeId, async step => {
                const node = currentNode(session, nodeId);
                const stage = stageOf(node);
                if (!stage || mode !== "node" && stage !== "source") throw new Error("请指定一个小说流程的有效工作节点。");
                if (stage === "source") {
                    excerpt(node);
                    seriesWritingContext(session, node.id);
                    const screenplay = await ensureStage(session, node, "screenplay");
                    const provider = node.metadata?.novelTextProvider ?? defaultNovelTextProvider;
                    step(screenplay.id, "正在生成改编剧本");
                    await writeScript(session, screenplay, node, provider, true);
                    const board = await ensureStage(session, currentNode(session, screenplay.id), "storyboard");
                    if (mode === "node") return "剧本已保存，可在分镜脚本调整镜头数后生成。";
                    step(board.id, "正在生成分镜脚本");
                    await writeStoryboard(session, board, currentNode(session, screenplay.id), provider, true);
                    if (mode === "text") return "剧本和分镜已保存，每个镜头可独立生成图片与视频。";
                    const current = currentNode(session, board.id);
                    step(board.id, "正在生成分镜图");
                    await runShotBatch(session, current, "image", nodeId);
                    step(board.id, "正在生成视频片段");
                    return runShotBatch(session, current, "video", nodeId);
                }
                if (stage === "images" || stage === "videos") {
                    const images = stage === "images" ? node : linked(session, nodeId, "images", "upstream");
                    const board = linked(session, images.id, "storyboard", "upstream");
                    return runShotBatch(session, board, stage === "images" ? "image" : "video", nodeId, node);
                }
                const screenplay = stage === "storyboard" ? linked(session, nodeId, "screenplay", "upstream") : node;
                const sources = session.getSnapshot().nodes.filter(item => item.type === NOVEL_NODE_TYPES.source &&
                    session.getSnapshot().connections.some(edge => edge.fromNodeId === item.id && edge.toNodeId === screenplay.id));
                const provider = sources[0]?.metadata?.novelTextProvider ?? screenplay.metadata?.novelTextProvider ?? defaultNovelTextProvider;
                if (stage === "screenplay") {
                    await writeScript(session, node, linked(session, nodeId, "source", "upstream"), provider, false);
                    await ensureStage(session, currentNode(session, nodeId), "storyboard");
                } else await writeStoryboard(session, node, screenplay, provider, false);
                return undefined;
            });
        },
    });
    return () => {
        dispose();
        if (owners.get(projectId) === session) owners.delete(projectId);
        useNovelProgress.setState(({ runs }) => ({ runs: { ...runs, [projectId]: undefined } }));
    };
}
