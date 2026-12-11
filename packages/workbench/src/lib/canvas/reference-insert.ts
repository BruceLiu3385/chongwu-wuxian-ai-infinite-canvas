import { nanoid } from "nanoid";
import type { PluginCanvas, ReadonlyCanvasNode } from "@infinite-canvas/plugin-sdk";
import type { CanvasDocumentOp } from "@infinite-canvas/shared/canvas/ops/apply";
import { CanvasNodeType, type CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import { PluginError } from "@infinite-canvas/shared/plugins";
import { commitHostTransaction } from "./host-transaction";

export function getReferenceTarget(nodes: readonly ReadonlyCanvasNode[], targetId: string) {
    const target = nodes.find((node) => node.id === targetId);
    if (!target) throw new PluginError("PLUGIN_NOT_FOUND");
    if (target.type === CanvasNodeType.Group) throw new PluginError("PLUGIN_OPERATION_FAILED");
    return target;
}

export function commitCanvasReferences(canvas: PluginCanvas, targetId: string, references: ReadonlyArray<Omit<CanvasNodeData, "position">>) {
    const snapshot = canvas.getSnapshot();
    const target = getReferenceTarget(snapshot.nodes, targetId);
    const gap = 32;
    const right = target.position.x - gap;
    const incoming = new Set(snapshot.connections.filter((edge) => edge.toNodeId === targetId).map((edge) => edge.fromNodeId));
    const occupied = [...snapshot.nodes].sort((a, b) => a.position.y - b.position.y);
    // Append under existing references already placed in this column.
    let y = occupied.reduce((next, node) => {
        const edge = node.position.x + node.width;
        return incoming.has(node.id) && edge > right - gap && edge <= target.position.x
            ? Math.max(next, node.position.y + node.height + gap)
            : next;
    }, target.position.y);
    const ops: CanvasDocumentOp[] = [];
    for (const reference of references) {
        const x = right - reference.width;
        for (const node of occupied) {
            if (y + reference.height + gap <= node.position.y) break;
            if (right + gap <= node.position.x || node.position.x + node.width + gap <= x) continue;
            y = Math.max(y, node.position.y + node.height + gap);
        }
        ops.push(
            { type: "add_node", node: { ...reference, position: { x, y } } },
            { type: "connect_nodes", connection: { id: nanoid(), fromNodeId: reference.id, toNodeId: targetId } },
        );
        y += reference.height + gap;
    }
    commitHostTransaction(canvas, ops, { selection: { nodeIds: [targetId], connectionId: null } });
}
