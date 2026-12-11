import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { parsePixelSize } from "@workbench/lib/media-size";
import { readImageBlob } from "@workbench/services/image-storage";

export async function normalizeNovelSeriesImage(image: string, size: string, signal: AbortSignal) {
    const dimensions = parsePixelSize(size);
    if (!dimensions) return image;
    try {
        const source = await readImageBlob(undefined, image, { signal });
        const bitmap = await createImageBitmap(source);
        try {
            signal.throwIfAborted();
            const { width, height } = dimensions;
            if (bitmap.width === width && bitmap.height === height) return source;
            const canvas = document.createElement("canvas");
            canvas.width = width;
            canvas.height = height;
            const context = canvas.getContext("2d");
            if (!context) throw new Error("Canvas 2D unavailable");
            const scale = Math.min(width / bitmap.width, height / bitmap.height);
            const fittedWidth = Math.round(bitmap.width * scale);
            const fittedHeight = Math.round(bitmap.height * scale);
            context.fillStyle = "#000";
            context.fillRect(0, 0, width, height);
            context.imageSmoothingQuality = "high";
            context.drawImage(bitmap, Math.floor((width - fittedWidth) / 2), Math.floor((height - fittedHeight) / 2), fittedWidth, fittedHeight);
            const fitted = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/png"));
            signal.throwIfAborted();
            if (!fitted) throw new Error("Image encoding failed");
            return fitted;
        } finally {
            bitmap.close();
        }
    } catch {
        signal.throwIfAborted();
        throw new ModelExecutionError("MODEL_FAILED", `模型已返回图片，但画布无法保存统一尺寸的首帧（${size}）。`);
    }
}
