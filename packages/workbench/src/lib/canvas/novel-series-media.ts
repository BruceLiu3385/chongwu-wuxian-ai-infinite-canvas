import type { CanvasSnapshot, ReadonlyCanvasNode } from "@infinite-canvas/plugin-sdk";
import type { ScopeBinding } from "@infinite-canvas/plugin-sdk/runtime";
import { formatConfigReference } from "@infinite-canvas/shared/canvas/config-references";
import { CanvasNodeType, NOVEL_NODE_TYPES } from "@infinite-canvas/shared/canvas/schema/canvas";
import { getNodeMediaResource } from "./canvas-resource-references";
import { novelSeriesImageSize, resolveNovelSeries, resolveNovelShotCast, resolveNovelShotDesigns } from "./novel-series";
import { novelShotImagePrompt } from "./novel-shot-prompts";
import { fingerprintNovelValue } from "./novel-images";

type Graph = Pick<CanvasSnapshot, "nodes" | "connections">;
export type SeriesContext = ReturnType<typeof resolveNovelSeries>;
type LinkedSeries = Extract<NonNullable<SeriesContext>, { settings: object }>;

export function novelSeriesReadiness(context: SeriesContext) {
    if (!context) return;
    if (!context.series) return context.issue;
    if (!context.settings.style.trim()) return "请先在系列设定填写统一画风。";
    if (!context.settings.imageModel) return "请先在系列设定选择统一的分镜图模型。";
    if (!context.chapterCast) return "请先确认本集角色，无出场角色的章节也可保存空名单。";
    const missing = context.chapterCast.filter(id => !context.characters.some(role => role.node.id === id));
    if (missing.length) return "本集角色中有已断开或删除的角色，请重新保存本集角色。";
    const incomplete = context.characters.filter(role => context.chapterCast?.includes(role.node.id) && !role.profile.identity.trim());
    if (incomplete.length) return `请先补充角色的固定外观：${incomplete.map(role => role.profile.name).join("、")}。`;
}

export function novelSeriesWritingContext(context: LinkedSeries, useFullRoster = false) {
    const writingDesign = ({ node, profile }: LinkedSeries["locations"][number]) => ({
        id: node.id, name: profile.name, aliases: [...profile.aliases],
        description: profile.description, continuity: profile.continuity,
    });
    return {
        title: context.series.title,
        style: context.settings.style,
        aspectRatio: context.settings.aspectRatio,
        characters: context.characters.filter(role => useFullRoster || context.chapterCast?.includes(role.node.id))
            .map(({ node, profile }) => ({
                id: node.id, name: profile.name, aliases: [...profile.aliases],
                identity: profile.identity, wardrobe: profile.wardrobe,
            })),
        ...(!useFullRoster && context.locations.length > 0 && { locations: context.locations.map(writingDesign) }),
        ...(!useFullRoster && context.props.length > 0 && { props: context.props.map(writingDesign) }),
    };
}

export function novelSeriesShot(graph: Graph, node: ReadonlyCanvasNode, scope: ScopeBinding, mode: "render" | "execute") {
    const context = resolveNovelSeries(graph, node.id);
    const binding = node.metadata?.novelShotCard;
    if (!context || !binding) return;
    if (!context.series) return { issue: context.issue };
    const selection = resolveNovelShotCast(context, binding.shot, node.metadata?.novelCastOverrides);
    const designs = resolveNovelShotDesigns(context, binding.shot, node.metadata?.novelDesignOverrides);
    const readImages = (references: readonly ReadonlyCanvasNode[]) => references.flatMap(reference => {
        const media = getNodeMediaResource(reference, undefined, scope, mode);
        const key = media?.kind === "image" && (media.storageKey || media.url);
        return key ? [{ id: reference.id, key, title: reference.title }] : [];
    });
    const roles = selection.characters.map(({ node: role, profile, references }) => ({
        node: role, profile, images: readImages(references),
    }));
    const withImages = (design: LinkedSeries["locations"][number]) => ({ ...design, images: readImages(design.references) });
    const location = designs.location && withImages(designs.location);
    const props = designs.props.map(withImages);
    const assets = [...(location ? [location] : []), ...props];
    const missingImages = roles.filter(role => !role.images.length).map(role => role.profile.name);
    const duplicateImages = new Set<string>();
    const owners = new Map<string, string>();
    const castReferences = roles.flatMap(role => role.images.filter(image => {
        const owner = owners.get(image.key);
        if (owner && owner !== role.node.id) duplicateImages.add(image.title);
        if (owner) return false;
        owners.set(image.key, role.node.id);
        return true;
    }));
    const referenceMap = new Map(castReferences.map(image => [image.key, image]));
    for (const asset of assets) {
        for (const image of asset.images) {
            if (!referenceMap.has(image.key)) referenceMap.set(image.key, image);
        }
    }
    const designIssue = designs.unresolvedLocation || designs.unresolvedProps.length
        ? "本镜有场景或道具已移出所属系列，请重新选择。" : assets.some(({ profile, images }) => !profile.description.trim() && !profile.continuity.trim() && !images.length)
            ? "本镜引用了尚未准备好的场景或道具，请先填写设计描述或关联参考图。" : undefined;
    const issue = novelSeriesReadiness(context) ?? designIssue ?? (!selection.declared ? "请为本镜确认出场角色，可明确选择无出场角色。"
        : selection.unresolved.length ? "本镜有角色未归入本集已确认名单，请重新选择出场角色。"
            : missingImages.length ? `请给以下角色连接可用的定装图：${missingImages.join("、")}。`
                : duplicateImages.size ? `同一张定装图分配给了不同角色，请检查：${[...duplicateImages].join("、")}。` : undefined);
    return {
        context, roles, location, props, designs,
        references: [...referenceMap.values()], issue, declared: selection.declared,
        size: novelSeriesImageSize(context.settings),
    };
}

export function novelSeriesShotForOutput(graph: Graph, output: ReadonlyCanvasNode) {
    const stageId = output.metadata?.novelOrigin?.stageId;
    return graph.nodes.find(node => node.id === stageId && node.type === NOVEL_NODE_TYPES.shot &&
        graph.connections.some(edge => edge.fromNodeId === node.id && edge.toNodeId === output.id));
}

export function novelSeriesActiveFrame(graph: Graph, node: ReadonlyCanvasNode, scope: ScopeBinding, mode: "render" | "execute") {
    const targets = new Set(graph.connections.filter(edge => edge.fromNodeId === node.id).map(edge => edge.toNodeId));
    const shot = node.metadata?.novelShotCard?.shot;
    if (!shot) return;
    return graph.nodes.findLast(candidate => candidate.type === CanvasNodeType.Image && targets.has(candidate.id) &&
        candidate.metadata?.novelOrigin?.stageId === node.id &&
        novelShotImagePrompt(candidate.metadata.novelOrigin.shot) === novelShotImagePrompt(shot) &&
        getNodeMediaResource(candidate, undefined, scope, mode)?.kind === "image");
}

type ShotSeries = NonNullable<ReturnType<typeof novelSeriesShot>>;
export type ReadySeriesShot = Extract<ShotSeries, { roles: object }>;

export function novelSeriesShotPrompt(prompt: string, series: ReadySeriesShot, kind: "image" | "video", frameId?: string, composer = false) {
    const { style, aspectRatio } = series.context.settings;
    const extraImages = series.references.filter(reference => reference.id !== frameId);
    const label = (id: string) => {
        if (composer) return formatConfigReference(id);
        return id === frameId ? "图片1" : `图片${extraImages.findIndex(reference => reference.id === id) + (frameId ? 2 : 1)}`;
    };
    const imageLabels = (images: ReadySeriesShot["references"]) => [...new Set(images.flatMap(({ key }) => {
        const attached = series.references.find(reference => reference.key === key);
        return attached ? [label(attached.id)] : [];
    }))].join("、");
    const designLine = (kind: string, { profile, images }: ReadySeriesShot["props"][number]) => {
        const references = imageLabels(images);
        const description = [profile.description, profile.continuity && `连续性：${profile.continuity}`].filter(Boolean).join("；");
        return `${kind} ${profile.name}${description ? `：${description}` : ""}${references ? `。参考：${references}` : ""}。`;
    };
    const hasDesign = Boolean(series.location || series.props.length);
    return [
        "按下列系列设定制作当前镜头。身份和画风以系列设定为准，镜头正文控制动作、构图和拍摄内容。",
        `全系列画风：${style}`,
        `画面比例：${aspectRatio}${kind === "image" ? `，首帧目标尺寸 ${series.size}` : ""}。`,
        frameId && `${label(frameId)} 是必须使用的首帧。${hasDesign ? "其余附件按下方标注作为人物、场景或道具的参考。" : "其余定装图只用于人物身份、外观和服装。"}`,
        series.roles.length ? "严格区分每位出场角色的定装图。保持脸型、五官、年龄感、发型和可辨识特征，不把不同角色的特征合并。"
            : "本镜无出场角色，不添加人物。",
        ...series.roles.map(role => {
            const images = imageLabels(role.images);
            const description = [role.profile.name, role.profile.identity,
                role.profile.wardrobe && `默认服装与道具：${role.profile.wardrobe}。仅在镜头明确换装时更换，人物身份保持一致`].filter(Boolean).join("；");
            return `角色 ${description}${images ? `。定装：${images}` : ""}。`;
        }),
        series.location && designLine("场景", series.location),
        ...series.props.map(prop => designLine("道具", prop)),
        hasDesign && "场景参考只约束空间、陈设和美术设计，道具参考只约束对应物件。保持本镜已有的动作与状态，不引入参考图里无关的人物或物件。",
        prompt,
    ].filter(Boolean).join("\n");
}

export function novelSeriesMediaInputs(series: ReadySeriesShot, prompt: string, model: string, frame?: { id: string; key: string }) {
    const assets = [series.location, ...series.props].flatMap(asset =>
        asset ? [[asset.node.id, asset.profile, asset.images.map(({ id, key }) => [id, key])]] : []);
    return [series.context.series.id, series.context.settings, prompt, model, frame,
        series.roles.map(role => [role.node.id, role.profile, role.images.map(({ id, key }) => [id, key])]),
        ...(assets.length ? [assets] : [])];
}

export async function novelSeriesFrameIssue(series: ReadySeriesShot, frame: ReadonlyCanvasNode | undefined, shot: NonNullable<ReadonlyCanvasNode["metadata"]>["novelShotCard"]) {
    const prior = frame?.metadata?.novelSeriesMedia;
    if (!prior || !shot) return;
    const prompt = frame.metadata?.composerContent ?? novelShotImagePrompt(shot.shot);
    const current = await fingerprintNovelValue(novelSeriesMediaInputs(series, prompt, series.context.settings.imageModel ?? ""));
    if (prior.signature !== current) return "首帧使用了旧的角色、场景、道具或系列设定。请先重新生成分镜图。";
}
