import { nanoid } from "nanoid";
import { NOVEL_NODE_TYPES, type CanvasGraph, type CanvasNodeData, type CanvasNodeMetadata, type Position } from "@infinite-canvas/shared/canvas/schema/canvas";
import { createCanvasNode } from "./canvas-node-factory";

export const NOVEL_STAGES = {
    source: "小说原文",
    screenplay: "改编剧本",
    storyboard: "分镜脚本",
    images: "分镜图片",
    videos: "视频片段",
} as const;
export type NovelStage = keyof typeof NOVEL_STAGES;
export const novelStages = Object.keys(NOVEL_STAGES) as NovelStage[];
type NodeGeometry = Pick<CanvasNodeData, "position" | "width" | "height">;

export function createNovelWorkflowGraph(position: Position, text?: string, { expanded = false }: { expanded?: boolean } = {}): CanvasGraph {
    const stages = expanded ? novelStages : ["source"] as const;
    const nodes = stages.map((stage, index) => {
        const node = createCanvasNode(NOVEL_NODE_TYPES[stage], { x: position.x + index * 498, y: position.y },
            stage === "source" && text ? { content: text } : undefined);
        return { ...node, title: NOVEL_STAGES[stage] };
    });
    return { nodes, connections: nodes.slice(1).map((node, index) => ({
        id: nanoid(), fromNodeId: nodes[index].id, toNodeId: node.id,
    })) };
}

function placeNovelNeighbor(node: CanvasNodeData, nodes: readonly NodeGeometry[], position: Position) {
    node.position = position;
    for (const other of [...nodes].sort((left, right) => left.position.y - right.position.y)) {
        if (other.position.x + other.width + 36 <= node.position.x || node.position.x + node.width + 36 <= other.position.x ||
            other.position.y + other.height + 56 <= node.position.y || node.position.y + node.height + 56 <= other.position.y) continue;
        node.position.y = other.position.y + other.height + 56;
    }
    return node;
}

export function positionNovelChild(node: CanvasNodeData, parent: NodeGeometry, nodes: readonly NodeGeometry[], y = parent.position.y) {
    return placeNovelNeighbor(node, nodes, { x: parent.position.x + parent.width + 104, y });
}

export function positionNovelParent(node: CanvasNodeData, child: NodeGeometry, nodes: readonly NodeGeometry[], y = child.position.y) {
    return placeNovelNeighbor(node, nodes, { x: child.position.x - node.width - 104, y });
}

export function makeNovelStage(stage: NovelStage, parent: NodeGeometry, nodes: readonly NodeGeometry[], metadata?: CanvasNodeMetadata) {
    const node = createCanvasNode(NOVEL_NODE_TYPES[stage], parent.position, metadata);
    node.title = NOVEL_STAGES[stage];
    return positionNovelChild(node, parent, nodes);
}
