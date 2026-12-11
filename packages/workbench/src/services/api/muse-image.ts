import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { blobSha256, sha256 } from "@infinite-canvas/shared/utils/sha256";
import { readImageBlob } from "@workbench/services/image-storage";
import type { ReferenceImage } from "@workbench/types/image";

export const nativeMuseImageModel = "muse-image";
export const nativeMuseImageOption = `cw-muse-native::${nativeMuseImageModel}`;
const imagesPath = "/cw/muse/v1/images";
const extensions = new Map([["image/png", "png"], ["image/jpeg", "jpg"], ["image/webp", "webp"]]);

type ImageReceipt = {
    id?: string;
    status?: string;
    message?: string;
    thread_url?: string;
    approval_required?: boolean;
    submission_unknown?: boolean;
    error?: { message?: string; code?: string };
};
type PendingImage = { key: string; receipt?: ImageReceipt; busy: boolean };
const pendingImages = new Map<string, PendingImage>();

export function isNativeMuseImageCall(groupId: string, model: string, baseUrl: string) {
    const location = globalThis.location;
    return !!location && ["127.0.0.1", "localhost"].includes(location.hostname) && groupId === "cw-muse-native" &&
        model === nativeMuseImageModel && baseUrl.replace(/\/$/, "") === location.origin + "/cw/muse/v1";
}

function imageError(message: string, receipt?: ImageReceipt) {
    const link = receipt?.thread_url;
    const original = link && /^https:\/\/muse\.ai\/thread\/(?!new$)[\w-]{1,120}$/.test(link) ? ` 原 Muse 对话：${link}` : "";
    const id = receipt?.id && /^[a-f0-9-]{36}$/i.test(receipt.id) ? ` 任务号：${receipt.id}` : "";
    return new ModelExecutionError("MODEL_FAILED", `${message}${id}${original}`);
}

export async function requestNativeMuseImage(prompt: string, ratio: string, references: readonly ReferenceImage[], signal?: AbortSignal): Promise<Blob> {
    signal?.throwIfAborted();
    let blobs: Blob[];
    try {
        blobs = await Promise.all(references.map(image => readImageBlob(image.storageKey, image.url || image.dataUrl, { signal })));
    } catch {
        signal?.throwIfAborted();
        throw imageError("画布暂时无法读取已连线的参考图，未提交 Muse 生图任务。");
    }
    if (blobs.some(blob => !blob.size || !extensions.has(blob.type))) {
        throw imageError("Muse 生图参考仅支持 PNG、JPEG 或 WebP，请检查已连线素材。任务尚未提交。");
    }
    const hashes = await Promise.all(blobs.map(blobSha256));
    const signature = await sha256(new TextEncoder().encode(JSON.stringify([prompt, ratio, hashes])).buffer);
    signal?.throwIfAborted();
    const active: PendingImage = pendingImages.get(signature) ?? { key: crypto.randomUUID(), busy: false };
    if (active.busy) throw imageError("相同内容已有 Muse 生图任务正在等待。", active.receipt);
    active.busy = true;
    pendingImages.set(signature, active);
    const init = { signal, redirect: "error" as const, cache: "no-store" as const };
    try {
        if (!active.receipt?.id) {
            const body = new FormData();
            body.set("model", nativeMuseImageModel);
            body.set("prompt", prompt);
            body.set("count", "1");
            if (ratio !== "auto") body.set("ratio", ratio);
            blobs.forEach((blob, index) => body.append("image[]", blob, `reference-${index + 1}.${extensions.get(blob.type)}`));
            const response = await fetch(imagesPath, { ...init, method: "POST", headers: { "Idempotency-Key": active.key }, body });
            const receipt = await response.json() as ImageReceipt;
            if (!response.ok) {
                if (response.status < 500 && receipt.error?.code !== "muse_submission_pending") pendingImages.delete(signature);
                throw imageError(receipt.error?.message || "本机 Muse 生图未就绪，请检查默认账号授权。", receipt);
            }
            if (!receipt.id || !/^[a-f0-9-]{36}$/i.test(receipt.id)) throw imageError("Muse 生图回执无效，请到原授权窗口核对，避免重复提交。");
            active.receipt = receipt;
        }
        const id = active.receipt.id;
        // 与现有 Muse 视频使用同样的查询间隔和等待窗口。重试按钮只读已有回执，首次 POST 不会自动重试。
        for (let attempt = 0; attempt <= 120; attempt++) {
            signal?.throwIfAborted();
            if (attempt) await new Promise<void>(resolve => setTimeout(resolve, 2500));
            const receiptResponse = await fetch(`${imagesPath}/${id}`, init);
            const receipt = await receiptResponse.json() as ImageReceipt;
            if (!receiptResponse.ok || receipt.id !== id) {
                throw imageError(receipt.error?.message || "无法查询原 Muse 生图任务。", active.receipt);
            }
            active.receipt = receipt;
            if (receipt.status === "completed") {
                const response = await fetch(`${imagesPath}/${id}/content`, init);
                const blob = response.ok ? await response.blob() : undefined;
                if (!blob?.size || !extensions.has(blob.type)) throw imageError("Muse 完成的任务暂时无法取回图片。请查阅原对话后重试读取。", receipt);
                pendingImages.delete(signature);
                return blob;
            }
            if (receipt.submission_unknown) throw imageError(receipt.message || "Muse 生图的提交状态未确认，请核对原任务。", receipt);
            if (receipt.approval_required || receipt.status === "approval") {
                throw imageError("Muse 正在等待审核。请先在原对话处理，再回到画布重试读取这笔任务。", receipt);
            }
            if (receipt.status === "failed") {
                pendingImages.delete(signature);
                throw imageError(receipt.message || "Muse 在原对话报告生图失败。", receipt);
            }
            if (!["queued", "submitting", "running", "pending"].includes(receipt.status ?? "")) {
                throw imageError(receipt.message || "Muse 未报告可确认的生图状态。", receipt);
            }
        }
        throw imageError("Muse 仍在处理或取回图片。请到原对话核对，或回到画布重试读取。", active.receipt);
    } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof ModelExecutionError) throw error;
        throw imageError(active.receipt ? "无法取回原 Muse 生图任务，请核对原对话后重试读取。" : "无法确认 Muse 是否收到生图任务，请先核对授权窗口。", active.receipt);
    } finally {
        active.busy = false;
    }
}
