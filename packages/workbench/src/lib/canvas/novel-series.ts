import type { CanvasSnapshot, ReadonlyCanvasNode, ReadonlySnapshot } from "@infinite-canvas/plugin-sdk";
import { CanvasNodeType, NOVEL_NODE_TYPES, type CanvasNovelCharacter, type CanvasNovelDesign, type CanvasNovelDesignSelection, type CanvasNovelSeries, type CanvasNovelShot } from "@infinite-canvas/shared/canvas/schema/canvas";
import { computeMediaSize } from "@workbench/lib/media-size";
import { canvasNeighbors, canvasNodeIndex } from "./graph-index";

type Graph<Node extends ReadonlyCanvasNode> = Pick<CanvasSnapshot, "connections"> & { nodes: readonly Node[] };

type NovelSeriesAsset<Node extends ReadonlyCanvasNode, Profile> = {
    node: Node;
    profile: ReadonlySnapshot<Profile>;
    references: Node[];
};
export type NovelSeriesCharacter<Node extends ReadonlyCanvasNode = ReadonlyCanvasNode> = NovelSeriesAsset<Node, CanvasNovelCharacter>;
export type NovelSeriesDesign<Node extends ReadonlyCanvasNode = ReadonlyCanvasNode> = NovelSeriesAsset<Node, CanvasNovelDesign>;

export type NovelSeriesContext<Node extends ReadonlyCanvasNode = ReadonlyCanvasNode> = {
    issue?: undefined;
    series: Node;
    settings: CanvasNovelSeries;
    characters: NovelSeriesCharacter<Node>[];
    locations: NovelSeriesDesign<Node>[];
    props: NovelSeriesDesign<Node>[];
    chapter?: Node;
    chapterCast?: readonly string[];
} | {
    issue: string;
    series?: undefined;
    settings?: undefined;
    characters: [];
    locations: [];
    props: [];
    chapter?: undefined;
    chapterCast?: undefined;
};

export const defaultNovelSeries: Readonly<CanvasNovelSeries> = Object.freeze({ style: "", aspectRatio: "16:9", imageResolution: "1k" });

const productionTypes = new Set<string>([
    NOVEL_NODE_TYPES.source, NOVEL_NODE_TYPES.screenplay, NOVEL_NODE_TYPES.storyboard,
    NOVEL_NODE_TYPES.shot, NOVEL_NODE_TYPES.images, NOVEL_NODE_TYPES.videos, CanvasNodeType.Text,
]);

export function novelSeriesImageSize(settings: Readonly<CanvasNovelSeries>) {
    return computeMediaSize(settings.imageResolution === "auto" ? "1k" : settings.imageResolution, settings.aspectRatio);
}

export function resolveNovelSeries<Node extends ReadonlyCanvasNode>(graph: Graph<Node>, nodeId: string): NovelSeriesContext<Node> | undefined {
    // 两个索引都返回同一份 nodes 快照中的原对象。
    const start = canvasNodeIndex(graph.nodes).get(nodeId)?.node as Node | undefined;
    if (!start) return;
    const upstream = (id: string) => canvasNeighbors(graph, id, "upstream", "node") as Node[];
    const queue = [{ node: start, depth: 0 }];
    const visited = new Set([nodeId]);
    const seriesNodes: Node[] = [];
    const sourceNodes: typeof queue = [];
    const storyboardNodes: typeof queue = [];
    for (let index = 0; index < queue.length; index++) {
        const { node, depth } = queue[index];
        if (node.type === NOVEL_NODE_TYPES.series) {
            seriesNodes.push(node);
            continue;
        }
        if (node.type === NOVEL_NODE_TYPES.source) sourceNodes.push({ node, depth });
        if (node.type === NOVEL_NODE_TYPES.storyboard) storyboardNodes.push({ node, depth });
        for (const parent of upstream(node.id)) {
            if (!visited.has(parent.id) && (parent.type === NOVEL_NODE_TYPES.series || productionTypes.has(parent.type))) {
                visited.add(parent.id);
                queue.push({ node: parent, depth: depth + 1 });
            }
        }
    }
    if (!seriesNodes.length) return;
    if (seriesNodes.length > 1) return { issue: "这个节点连接了多个系列。请只保留所属系列的上游连线。", characters: [], locations: [], props: [] };
    const series = seriesNodes[0];
    const ancestors = sourceNodes.length ? sourceNodes : storyboardNodes;
    const nearest = ancestors.filter(entry => entry.depth === ancestors[0]?.depth);
    if (nearest.length > 1) return { issue: "这个节点连接了多个同级章节。请只保留所属章节的上游连线。", characters: [], locations: [], props: [] };
    const chapter = nearest[0]?.node;
    const inputs = upstream(series.id);
    const collectAssets = <Profile extends { name: string }>(type: string, getProfile: (node: Node) => Profile | undefined) => inputs.flatMap(node => {
        const profile = node.type === type ? getProfile(node) : undefined;
        if (!profile?.name.trim()) return [];
        return [{ node, profile, references: upstream(node.id).filter(reference => reference.type === CanvasNodeType.Image) }];
    });
    return {
        series, settings: series.metadata?.novelSeries ?? defaultNovelSeries, chapter, chapterCast: chapter?.metadata?.novelChapterCast,
        characters: collectAssets(NOVEL_NODE_TYPES.character, node => node.metadata?.novelCharacter),
        locations: collectAssets(NOVEL_NODE_TYPES.location, node => node.metadata?.novelDesign),
        props: collectAssets(NOVEL_NODE_TYPES.prop, node => node.metadata?.novelDesign),
    };
}

export function novelChapterCharacters<Node extends ReadonlyCanvasNode>(context?: NovelSeriesContext<Node>): NovelSeriesCharacter<Node>[] {
    const ids = context?.chapterCast && new Set(context.chapterCast);
    return context?.characters.filter(character => !ids || ids.has(character.node.id)) ?? [];
}

const normalizeRole = (value: string) => value.normalize("NFKC").trim().toLowerCase();

export function resolveNovelShotCast<Node extends ReadonlyCanvasNode>(
    context: NovelSeriesContext<Node> | undefined,
    shot: ReadonlySnapshot<CanvasNovelShot>,
    overrides?: readonly string[],
) {
    const names = overrides ?? shot.production?.characters;
    const roster = novelChapterCharacters(context);
    const matches = new Map<string, NovelSeriesCharacter<Node>>();
    const unresolved = new Set<string>();
    for (const name of names ?? []) {
        const normalized = normalizeRole(name);
        if (!normalized) continue;
        const exact = roster.find(member => member.node.id === name);
        const candidates = exact ? [exact] : overrides ? [] : roster.filter(({ profile }) =>
            [profile.name, ...profile.aliases].some(value => normalizeRole(value) === normalized));
        if (candidates.length === 1) matches.set(candidates[0].node.id, candidates[0]);
        else unresolved.add(name);
    }
    return { characters: [...matches.values()], unresolved: [...unresolved], declared: names !== undefined };
}

export function resolveNovelShotDesigns<Node extends ReadonlyCanvasNode>(
    context: NovelSeriesContext<Node> | undefined,
    shot: ReadonlySnapshot<CanvasNovelShot>,
    overrides?: ReadonlySnapshot<CanvasNovelDesignSelection>,
) {
    const locationId = overrides?.locationId !== undefined ? overrides.locationId : shot.production?.locationId;
    const propIds = overrides?.propIds ?? shot.production?.propIds;
    const location = locationId ? context?.locations.find(entry => entry.node.id === locationId) : undefined;
    const props: NovelSeriesDesign<Node>[] = [];
    const unresolvedProps: string[] = [];
    for (const id of new Set(propIds)) {
        const prop = context?.props.find(entry => entry.node.id === id);
        if (prop) props.push(prop);
        else unresolvedProps.push(id);
    }
    return {
        location, props,
        unresolvedLocation: locationId && !location ? locationId : undefined,
        unresolvedProps,
        declaredLocation: locationId !== undefined,
        declaredProps: propIds !== undefined,
    };
}
