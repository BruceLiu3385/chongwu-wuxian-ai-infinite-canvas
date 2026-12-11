import { CanvasNodeType, type CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import { captureVideoFrame } from "./canvas-video-frame";
import { prepareImage } from "./canvas-session-media";
import { imageMetadata } from "./canvas-node-factory";
import { fitNodeSize } from "./canvas-node-size";
import type { CanvasSession } from "./canvas-session";
import { ensureNovelShotImage, getNovelShotImage, hasNovelMediaTask, novelChildren, readyNovelMedia } from "./novel-images";
import { requireVideoFrameSource } from "./video-frame-command";

export async function useNovelVideoFirstFrame(session: CanvasSession, readShot: () => CanvasNodeData, videoNodeId: string, signal: AbortSignal) {
    const original = readShot();
    const card = original.metadata?.novelShotCard;
    const readVideo = () => {
        const video = novelChildren(session, original.id, CanvasNodeType.Video).find(node => node.id === videoNodeId);
        if (video?.metadata?.novelOrigin?.stageId !== original.id || hasNovelMediaTask(video)) {
            throw new Error("请选择这个镜头已完成的成片。");
        }
        return readyNovelMedia(session, video, "video") ?? null;
    };
    const source = requireVideoFrameSource(readVideo());
    const operation = AbortSignal.any([signal, session.signal, source.signal]);
    const emptyFrame = (shot: CanvasNodeData) => {
        const frame = getNovelShotImage(session, shot);
        if (readyNovelMedia(session, frame, "image") || frame && hasNovelMediaTask(frame)) {
            throw new Error("镜头已有首帧或正在准备首帧，请先处理原节点。");
        }
        return frame;
    };
    const current = (frameId?: string) => {
        operation.throwIfAborted();
        const shot = readShot();
        if (shot.metadata?.novelShotCard !== card || emptyFrame(shot)?.id !== frameId) {
            throw new Error("镜头或首帧节点已改变，请重新提取。");
        }
        requireVideoFrameSource(readVideo(), source);
        return shot;
    };

    const frameId = emptyFrame(original)?.id;
    const blob = await captureVideoFrame(source, "first", 0, operation);
    const shot = current(frameId);
    const target = await ensureNovelShotImage(session, shot);
    current(target.id);
    const image = await prepareImage(blob, operation);
    current(target.id);
    session.transact([{
        type: "update_node", id: target.id, patch: fitNodeSize(image.width, image.height, 420, 420),
        metadata: { ...imageMetadata(image), errorDetails: undefined },
    }], { source: { kind: "ui" } });
    await session.flush();
    operation.throwIfAborted();
    return { imageNodeId: target.id };
}
