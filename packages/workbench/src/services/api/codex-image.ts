export const nativeCodexImageGroup = "cw-codex-native";
export const nativeCodexImageModel = "本机 Codex 生图";
export const nativeCodexImageOption = `${nativeCodexImageGroup}::${nativeCodexImageModel}`;

export const nativeCodexImageBasePath = "/cw/agent";
const imageTypes = new Set(["image/png", "image/jpeg", "image/webp"]);

export function isNativeCodexImageCall(groupId: string, model: string, baseUrl: string) {
    const location = globalThis.location;
    return !!location && ["127.0.0.1", "localhost"].includes(location.hostname) && groupId === nativeCodexImageGroup
        && model === nativeCodexImageModel && baseUrl === location.origin + nativeCodexImageBasePath;
}

export async function requestNativeCodexImage(prompt: string, signal?: AbortSignal): Promise<Blob> {
    if (!prompt.trim()) throw new Error("请填写图片提示词。");
    const response = await fetch(`${nativeCodexImageBasePath}/novel-image`, {
        method: "POST", redirect: "error", signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt }),
    }).catch(() => {
        signal?.throwIfAborted();
        throw new Error("本机 Codex 生图服务暂不可达，请检查崇伍画布是否正常启动。");
    });
    const contentType = response.headers.get("content-type")?.split(";")[0];
    if (!response.ok || !contentType || !imageTypes.has(contentType)) {
        const info = await response.json().catch(() => null);
        throw new Error(typeof info?.error === "string" ? info.error : "本机 Codex 未返回图片文件。");
    }
    return response.blob();
}
