import { nanoid } from "nanoid";
import { modelAssetUrl, type ModelAsset, ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { modelConnectionFingerprint } from "@infinite-canvas/shared/channels";
import type { VideoModelRequest } from "@infinite-canvas/shared/model-execution";

import { clampVideoSeconds, computeVideoSize, inferVideoRatio } from "@workbench/lib/media-size";
import { readMediaBlob, uploadMediaFile, type UploadedFile } from "@workbench/services/file-storage";
import { boolConfig, channelWrites, encodeGroupModel, findGroupModel, resolveModelRequestConfig, type AiConfig } from "@workbench/stores/use-config-store";
import { callScriptsReady } from "@workbench/stores/use-call-script-store";
import { models } from "./models/runtime";
import type { ModelRequestOptions, VideoGenerationResult, VideoGenerationTask, VideoGenerationTaskState, VideoTaskSubmission } from "./models/types";
import type { ReferenceImage } from "@workbench/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@workbench/types/media";

type VideoMediaOptions = ModelRequestOptions & { videos?: ReferenceVideo[]; audios?: ReferenceAudio[]; submissionKey?: string };
export type VideoPollingOptions = ModelRequestOptions & { onPending?: (state: Extract<VideoGenerationTaskState, { status: "pending" }>) => void };
const videoPollInterval = 2500;
const videoPollAttempts = 120;

function isLocalMuseBridge(baseUrl: string) {
    if (!URL.canParse(baseUrl)) return false;
    const url = new URL(baseUrl);
    return url.origin === globalThis.location?.origin && /^\/cw\/(?:muse|bridge\/(?:old|new))\/v1\/?$/.test(url.pathname);
}

function withDeadline(signal: AbortSignal | undefined, deadline: AbortSignal) {
    return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

export async function requestVideoGeneration(config: AiConfig, prompt: string, references: ReferenceImage[] = [], options?: VideoMediaOptions): Promise<VideoGenerationResult> {
    return waitForVideoGenerationTask(config, await createVideoGenerationTask(config, prompt, references, options), options);
}

// 每笔任务的随机标识参与摘要，待查记录不保存渠道凭据。
export function videoChannelFingerprint(config: AiConfig, model: string, token: string) {
    const target = findGroupModel(config, model);
    if (!target?.model) throw new ModelExecutionError("MODEL_VIDEO_CONNECTION_CHANGED");
    return modelConnectionFingerprint(token, target.channel, target.group);
}

export async function waitForVideoGenerationTask(config: AiConfig | (() => Promise<AiConfig>), task: VideoGenerationTask, options?: VideoPollingOptions): Promise<VideoGenerationResult> {
    let deadline: AbortSignal | undefined;
    let signal = options?.signal;
    const timedOut = () => new ModelExecutionError("MODEL_TIMEOUT", "本轮查询已超时。请点击「查询原任务」继续查看结果。");
    try {
        for (let attempt = 0; attempt < videoPollAttempts; attempt += 1) {
            signal?.throwIfAborted();
            const current = typeof config === "function" ? await config() : config;
            const origin = !models.tasks && findGroupModel(current, task.model)?.channel.baseUrl;
            if (!deadline && origin && isLocalMuseBridge(origin)) {
                deadline = AbortSignal.timeout(videoPollAttempts * videoPollInterval);
                signal = withDeadline(signal, deadline);
            }
            signal?.throwIfAborted();
            const state = await pollVideoGenerationTask(current, task, { ...options, signal });
            if (state.status === "completed") return state.result;
            if (state.status === "failed") {
                const error = new Error(state.error);
                error.name = "VideoTaskFailed";
                throw error;
            }
            options?.onPending?.(state);
            if (attempt < videoPollAttempts - 1) await delay(videoPollInterval, signal);
        }
    } catch (error) {
        options?.signal?.throwIfAborted();
        if (deadline?.aborted) throw timedOut();
        throw error;
    }
    throw timedOut();
}

export function isVideoTaskFailed(error: unknown): error is Error {
    return error instanceof Error && error.name === "VideoTaskFailed";
}

export function isLocalVideoPending(error: unknown) {
    return error instanceof ModelExecutionError && ["MODEL_UNAVAILABLE", "MODEL_TASK_PAUSED", "MODEL_VIDEO_CONNECTION_CHANGED", "MODEL_LOCAL_VIDEO_CONNECTION_UNVERIFIED"].includes(error.code);
}

export async function createVideoGenerationTask(config: AiConfig, prompt: string, references: ReferenceImage[] = [], options?: VideoMediaOptions): Promise<VideoGenerationTask> {
    await Promise.all([callScriptsReady, channelWrites.flush()]);
    const model = config.model || config.videoModel;
    const requestConfig = resolveModelRequestConfig(config, model);
    const localMuse = isLocalMuseBridge(requestConfig.baseUrl);
    const ratio = inferVideoRatio(config.size);
    const request = {
        call: requestConfig, prompt,
        images: references.map((image) => ({ url: image.url || image.dataUrl, storageKey: image.storageKey })),
        videos: options?.videos?.map((video) => ({ url: video.url, storageKey: video.storageKey })),
        audios: options?.audios?.map((audio) => ({ url: audio.url, storageKey: audio.storageKey })),
        options: { seconds: clampVideoSeconds(config.videoSeconds), size: normalizeVideoSize(config.size, config.vquality), resolution: normalizeVideoResolution(config.vquality), ratio: ratio === "auto" ? "16:9" : ratio, generateAudio: boolConfig(config.videoGenerateAudio, true), watermark: boolConfig(config.videoWatermark, false), mode: resolveVideoMode(config.videoMode, references.length, localMuse && requestConfig.scriptId === "chongwu-muse-video"), submissionKey: localMuse ? options?.submissionKey : undefined },
    };
    // 提交等待时间与本机视频工坊一致。
    const deadline = !models.tasks && localMuse ? AbortSignal.timeout(180_000) : undefined;
    let result: VideoTaskSubmission;
    try {
        result = await models.createVideoTask(request, deadline ? { ...options, signal: withDeadline(options?.signal, deadline) } : options);
    } catch (error) {
        options?.signal?.throwIfAborted();
        if (deadline?.aborted) throw new ModelExecutionError("MODEL_TIMEOUT", "未收到崇伍 Muse 的任务编号。请先在 Muse 专用窗口核对任务。");
        throw error;
    }
    const identity = { model: encodeGroupModel(requestConfig.groupId, requestConfig.model), scriptId: requestConfig.scriptId, script: requestConfig.script };
    return "id" in result ? { ...identity, id: result.id } : { ...identity, id: nanoid(), result: result.result };
}

export async function waitForLocalVideo(taskId: string, options?: ModelRequestOptions & { resume?: boolean }): Promise<VideoGenerationResult> {
    const snapshot = await models.tasks!.wait(taskId, { signal: options?.signal, target: options?.target, resume: options?.resume, onTerminalFailure: options?.onTerminal });
    const asset = snapshot.result as ModelAsset;
    return { url: modelAssetUrl(asset), mimeType: asset.mimeType };
}

export async function pollVideoGenerationTask(config: AiConfig, task: VideoGenerationTask, options?: ModelRequestOptions): Promise<VideoGenerationTaskState> {
    if (models.tasks && !task.result) return { status: "completed", result: await waitForLocalVideo(task.id, options) };
    await Promise.all([callScriptsReady, channelWrites.flush()]);
    if (!task.scriptId) throw new ModelExecutionError("MODEL_CONFIG_MISSING");
    const requestConfig = resolveModelRequestConfig(config, task.model, task.scriptId);
    if (task.result) return { status: "completed", result: task.result };
    return models.queryVideoTask({ call: { ...requestConfig, script: task.script }, taskId: task.id }, options);
}

export async function storeGeneratedVideo(result: VideoGenerationResult, signal?: AbortSignal): Promise<UploadedFile> {
    const source = await resolveGeneratedVideo(result, signal);
    return "external" in source ? source.external : uploadMediaFile(source.input, "video", signal);
}

export async function resolveGeneratedVideo(result: VideoGenerationResult, signal?: AbortSignal): Promise<{ input: string | Blob } | { external: UploadedFile & { url: string } }> {
    signal?.throwIfAborted();
    if (result.blob) return { input: result.blob };
    if (result.url) {
        if (!/^https?:\/\//i.test(result.url) || !URL.canParse(result.url)) return { input: result.url };
        try {
            return { input: await readMediaBlob(undefined, result.url, { signal }) };
        } catch (error) {
            signal?.throwIfAborted();
            if (!(error instanceof TypeError)) throw new ModelExecutionError("MODEL_RESULT_MISSING");
            return { external: { url: result.url, bytes: 0, mimeType: result.mimeType || "video/mp4" } };
        }
    }
    throw new Error("视频接口没有返回可播放的视频");
}

function resolveVideoMode(mode: string | undefined, imageCount: number, localMuse: boolean): VideoModelRequest["options"]["mode"] {
    if (mode === "first_ref") {
        if (!localMuse) throw new Error("首帧与独立参考图模式需要使用崇伍本机 Muse 视频。");
        if (!imageCount) throw new Error("请先为视频添加首帧。");
        return "first_ref";
    }
    if (mode === "reference" || imageCount > 2) return "reference";
    return "frames";
}

function normalizeVideoSize(value: string, resolution?: string) {
    if (value === "auto") return null;
    if (/^\d+x\d+$/.test(value || "")) return value;
    const ratio = inferVideoRatio(value || "16:9");
    if (ratio === "auto") return null;
    return computeVideoSize(resolution || "720", ratio);
}

function normalizeVideoResolution(value: string) {
    if (value === "low") return "480p";
    if (value === "auto" || value === "high" || value === "medium") return "720p";
    const resolution = value.replace(/p$/i, "") || "720";
    return `${resolution}p`;
}

function delay(ms: number, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        signal?.throwIfAborted();
        const abort = () => {
            clearTimeout(timer);
            reject(signal?.reason);
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", abort);
            resolve();
        }, ms);
        signal?.addEventListener("abort", abort, { once: true });
    });
}
