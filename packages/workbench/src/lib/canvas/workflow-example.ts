import { nanoid } from "nanoid";
import { applyOps } from "@infinite-canvas/shared/canvas/ops/apply";
import { CanvasNodeType, NOVEL_NODE_TYPES, WORKFLOW_NODE_TYPE, type CanvasGraph, type CanvasNodeData, type CanvasNodeMetadata, type CanvasNodeTypeId } from "@infinite-canvas/shared/canvas/schema/canvas";
import { nativeMuseImageOption } from "@workbench/services/api/muse-image";
import { createCanvasNode } from "./canvas-node-factory";
import { fingerprintNovelValue, novelShotTitle } from "./novel-images";
import { formatNovelScreenplay } from "./novel-screenplay";
import { selectNovelText } from "./novel-script";
import { resolveNovelSeries } from "./novel-series";
import { novelSeriesWritingContext } from "./novel-series-media";
import { novelShotImagePrompt, novelShotVideoPrompt } from "./novel-shot-prompts";
import { workflowExample } from "./workflow-example-content";

export const exampleProjectTitle = `${workflowExample.title} · 短剧工作流示例`;

export async function createWorkflowExample() {
    const story = workflowExample;
    const graph: CanvasGraph = { nodes: [], connections: [] };
    const videoModel = "cw-muse-native::muse-video";

    function add(type: CanvasNodeTypeId, title: string, x: number, y: number, metadata?: CanvasNodeMetadata, height?: number) {
        const node = createCanvasNode(type, { x, y }, metadata);
        const positioned = { ...node, title, position: { x, y }, height: height ?? node.height };
        graph.nodes.push(positioned);
        return positioned;
    }

    function link(from: CanvasNodeData, to: CanvasNodeData) {
        graph.connections.push({ id: nanoid(), fromNodeId: from.id, toNodeId: to.id });
    }

    function reference(title: string, prompt: string, y: number) {
        return add(CanvasNodeType.Image, title, 50, y + 36, {
            model: nativeMuseImageOption, prompt, composerContent: prompt, count: 1, size: "16:9",
        });
    }

    const mainY = 894;
    const guide = `从左到右，先确认系列与各集角色，再检查剧本、分镜和镜头卡。\n\n已有素材时，可直接上传到对应参考图节点。要继续出片，先补人物定装图，再从镜头卡生成或上传首帧，最后生成视频。场景和道具已按镜头引用，可按需补图。\n\n右侧复刻和续接在关联成片就绪后使用。旁白音频可上传，或选择已配置的音频模型。`;
    add(CanvasNodeType.Text, "工作流操作顺序", 1050, mainY - 300, { content: guide, status: "success" });
    const roles = story.characters.map((role, index) => {
        const y = 82 + index * 374;
        const card = add(NOVEL_NODE_TYPES.character, `人物定装 · ${role.name}`, 480, y, { novelCharacter: role }, 320);
        const image = reference(`${role.name} · 定装参考图`, `${story.series.style}\n人物定装参考。${role.name}，${role.identity}。服装：${role.wardrobe}。单人中近景，正面偏侧，脸部清楚。`, y);
        link(image, card);
        return { card, image };
    });
    function designs(kind: "location" | "prop", firstRow: number) {
        const label = kind === "location" ? "场景" : "道具";
        return (kind === "location" ? story.locations : story.props).map((design, index) => {
            const y = 82 + (firstRow + index) * 374;
            const card = add(NOVEL_NODE_TYPES[kind], `${label}设定 · ${design.name}`, 480, y, { novelDesign: design }, 320);
            const image = reference(`${design.name} · ${label}参考图`, `${story.series.style}\n${label}参考。${design.description}\n${design.continuity}\n画面中不出现人物。`, y);
            link(image, card);
            return { card, image };
        });
    }
    const locations = designs("location", roles.length);
    const props = designs("prop", roles.length + locations.length);
    const series = add(NOVEL_NODE_TYPES.series, `系列设定 · ${story.title}`, 1050, mainY, {
        novelSeries: { ...story.series, imageModel: nativeMuseImageOption },
    });
    for (const group of [roles, locations, props]) for (const { card } of group) link(card, series);

    const source = add(NOVEL_NODE_TYPES.source, "第 1 集 · 小说原文", 1550, mainY, {
        content: story.novel, novelChapterCast: roles.map(({ card }) => card.id), novelTextProvider: "muse",
        novelPlan: { screenplayInstructions: story.screenplayInstructions, storyboardInstructions: story.storyboardInstructions, shotCount: story.shots.length },
    });
    const script = add(NOVEL_NODE_TYPES.screenplay, "第 1 集 · 改编剧本", 2050, mainY, {
        content: formatNovelScreenplay(story.screenplay), novelScreenplay: story.screenplay, novelInstructions: story.screenplayInstructions,
    });
    const shots = story.shots.map(({ shot, locationIndex, propIndexes }) => ({
        ...shot,
        production: { ...shot.production, locationId: locations[locationIndex].card.id, propIds: propIndexes.map(index => props[index].card.id) },
    }));
    const board = add(NOVEL_NODE_TYPES.storyboard, "第 1 集 · 分镜脚本", 2550, mainY, {
        novelShots: shots, novelShotCount: shots.length, novelInstructions: story.storyboardInstructions, novelVideoModel: videoModel,
    });
    link(series, source);
    link(source, script);
    link(script, board);

    const batchImages = add(NOVEL_NODE_TYPES.images, "批量分镜图", 2550, mainY + 540);
    const batchVideos = add(NOVEL_NODE_TYPES.videos, "批量视频片段", 2550, mainY + 1050, { model: videoModel });
    link(board, batchImages);
    link(batchImages, batchVideos);

    const videos = shots.map((shot, index) => {
        const y = mainY + (index - 1) * 550;
        const title = novelShotTitle(shot, index);
        const designSources = [locations[story.shots[index].locationIndex].card, ...story.shots[index].propIndexes.map(i => props[i].card)];
        const shotCard = add(NOVEL_NODE_TYPES.shot, title, 3050, y, {
            novelShotCard: { storyboardId: board.id, index, shot }, novelManagedDesignIds: designSources.map(node => node.id),
        });
        const origin = { stageId: shotCard.id, key: shotCard.id, index, shot };
        const imagePrompt = novelShotImagePrompt(shot);
        const frame = add(CanvasNodeType.Image, `${title} · 首帧`, 3560, y + 82, {
            prompt: imagePrompt, composerContent: imagePrompt, count: 1, size: story.series.aspectRatio, model: nativeMuseImageOption, novelOrigin: origin,
        });
        const videoPrompt = novelShotVideoPrompt(shot);
        const video = add(CanvasNodeType.Video, `${title} · 视频`, 4020, y + 84, {
            prompt: videoPrompt, composerContent: videoPrompt, count: 1, seconds: String(shot.seconds), size: story.series.aspectRatio,
            model: videoModel, videoMode: "frames", novelOrigin: origin,
            generateAudio: shot.production.narration || shot.production.dialogue.length ? "true" : undefined,
        });
        link(board, shotCard);
        for (const design of designSources) link(design, shotCard);
        link(shotCard, frame);
        link(shotCard, video);
        link(frame, video);
        return video;
    });

    const firstVideo = videos[0];
    const finalVideo = videos[videos.length - 1];
    link(firstVideo, add(WORKFLOW_NODE_TYPE, "分段复刻 · 第一镜", 4560, firstVideo.position.y - 84, {
        videoWorkflow: { mode: "replica", sourceNodeId: firstVideo.id, channel: "muse", seconds: 6,
            prompts: ["保留原片人物、服装、码头布局和光线变化，按原片动作顺序复刻。"] },
    }));
    link(finalVideo, add(WORKFLOW_NODE_TYPE, "尾帧续接 · 最后一镜", 4560, finalVideo.position.y - 84, {
        videoWorkflow: { mode: "tail", sourceNodeId: finalVideo.id, channel: "muse", seconds: 6,
            prompts: ["从原片尾帧继续。保持角色、道具和风向，延续镜头内原有动作和环境声。"] },
    }));

    const narration = shots.filter(shot => shot.production.narration.trim())
        .map(shot => shot.production.narration).join("\n");
    const narrationText = add(CanvasNodeType.Text, "旁白稿", 3560, mainY + 410, { content: narration, status: "success" }, 120);
    link(narrationText, add(CanvasNodeType.Audio, "旁白音频", 4020, mainY + 410, { prompt: narration, composerContent: narration }));

    const seriesContext = resolveNovelSeries(graph, script.id);
    if (!seriesContext?.series) throw new Error("示例未连接到系列设定。");
    const writing = novelSeriesWritingContext(seriesContext);
    const [scriptSignature, boardSignature] = await Promise.all([
        fingerprintNovelValue([selectNovelText(story.novel), story.screenplayInstructions, writing]),
        fingerprintNovelValue([script.metadata?.content?.trim(), story.storyboardInstructions, shots.length, writing]),
    ]);
    const assetGroups = [["人物定装及参考图", roles], ["场景及参考图", locations], ["道具及参考图", props]] as const;
    const grouped = applyOps(graph, [
        { type: "update_node", id: script.id, metadata: { novelSignature: scriptSignature } },
        { type: "update_node", id: board.id, metadata: { novelSignature: boardSignature } },
        ...assetGroups.map(([title, members]) => ({
            type: "group_nodes" as const, id: nanoid(), title,
            ids: members.flatMap(({ card, image }) => [card.id, image.id]),
        })),
    ]);
    return { ...grouped, viewport: { x: -455, y: -235, k: 0.52 } };
}
