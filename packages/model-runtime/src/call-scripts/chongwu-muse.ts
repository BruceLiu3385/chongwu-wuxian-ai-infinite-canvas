import type { CallScript } from "@infinite-canvas/shared/models";
import { createCallScriptSource } from "./template.js";

export const chongwuMuseVideoScript: CallScript = {
    id: "chongwu-muse-video",
    name: "崇伍本机 Muse 视频",
    description: "通过崇伍本机连接提交 Muse 视频任务，支持首尾帧和多素材参考。",
    capability: "video",
    source: createCallScriptSource("video", String.raw`const { model, prompt, images, videos, audios, taskId, options, utils } = params;
const completed = new Set(["completed", "success", "succeeded", "done"]);
const failed = new Set(["failed", "error", "cancelled", "canceled", "expired", "rejected"]);
const approvals = new Set(["approval_required", "requires_approval", "waiting_approval", "awaiting_approval", "pending_approval", "approval_pending", "needs_approval", "manual_approval_required"]);

function unwrap(payload) {
    return payload?.data && typeof payload.data === "object" && !Array.isArray(payload.data)
        ? payload.data
        : payload;
}

function stateOf(body) {
    return String(body?.status || body?.state || body?.task_status || "").trim().toLowerCase();
}

function taskIdOf(body) {
    return [body?.id, body?.task_id, body?.taskId].find((value) => typeof value === "string" && /^[\w-]{1,120}$/.test(value));
}

// 部分版本会在任务回执或状态旁同时返回 error 字段。
async function taskData(request, hasTaskData) {
    try {
        return unwrap(await request);
    } catch (error) {
        const body = unwrap(error.response?.data);
        if (error.response?.status === 200 && hasTaskData(body)) return body;
        throw error;
    }
}

if (taskId) {
    const path = "/videos/" + encodeURIComponent(taskId);
    const body = await taskData(utils.http.get(path), stateOf);
    const status = stateOf(body);
    if (!status) throw new Error("MODEL_RESULT_MISSING");
    if (completed.has(status)) {
        return { status: "completed", result: await utils.http.get(path + "/content", { responseType: "blob" }) };
    }
    if (body.submission_unknown === true) return { status: "pending", message: body.user_error || "提交状态待核对，请到原 Muse 对话查看。" };
    if (failed.has(status) && !(body.background_readback === true && body.background_timeout === true)) {
        const message = typeof body.user_error === "string" && body.user_error.trim();
        return { status: "failed", message: message || "Muse 已报告这笔视频任务失败，请到原渠道核对。" };
    }
    const approval = body.approval_required === true || body.requires_approval === true ||
        [status, body.submission_state, body.approval_state, body.required_action?.type].some(value => approvals.has(String(value || "").toLowerCase().replace(/[ -]/g, "_")));
    let message = typeof body.message === "string" && body.message.trim() || "Muse 任务正在处理。";
    if (approval) message = "Muse 等待你批准，请打开 Muse 的原对话查看。";
    else if (body.background_readback) message = "Muse 正在后台核对成片。";
    else if (!body.message && ["queued", "queueing", "pending", "submitting"].includes(status)) message = "崇伍正在准备 Muse 提交。";
    else if (!body.message && ["processing", "generating", "running", "in_progress"].includes(status)) message = "Muse 正在生成视频。";
    return { status: "pending", progress: body.progress, message };
}

const { seconds, size, resolution, ratio, generateAudio, watermark } = options;
const aspect = ratio && ratio !== "auto" ? ratio : "16:9";
const dimensions = aspect.split(":").map(Number);
const shortSide = Number.parseInt(resolution, 10) || 720;
const factor = shortSide / Math.min(...dimensions);
const pixels = dimensions.map((part) => Math.round(part * factor / 2) * 2).join("x");
const firstWithReferences = options.mode === "first_ref";
const frames = options.mode === "frames" && images.length > 0 && images.length <= 2 && !videos.length && !audios.length;
if (firstWithReferences && !images.length) throw new Error("请先为视频添加首帧。");
const form = new FormData();
for (const [field, value] of Object.entries({
    model,
    prompt,
    seconds,
    ratio: aspect,
    size: size || pixels,
    resolution_name: resolution || "720p",
    generate_audio: generateAudio ?? true,
    watermark: watermark ?? false,
    mode: firstWithReferences ? "first_ref" : frames ? "frames" : "reference",
})) {
    form.set(field, String(value));
}

const extensions = {
    "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp",
    "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov", "video/x-matroska": "mkv",
    "audio/mpeg": "mp3", "audio/wav": "wav", "audio/x-wav": "wav", "audio/mp4": "m4a", "audio/ogg": "ogg",
};
async function appendReference(field, source, fallback, index, legacyField) {
    const blob = await utils.toBlob(source);
    const filename = "reference-" + (index + 1) + "." + (extensions[blob.type] || fallback);
    form.append(field, blob, filename);
    if (legacyField) form.append(legacyField, blob, filename);
}

for (const [index, source] of images.entries()) {
    const field = index === 0 && (frames || firstWithReferences) ? "first_frame" : frames ? "last_frame" : "image[]";
    await appendReference(field, source, "png", index, frames ? "images" : undefined);
}
for (const [index, source] of videos.entries()) {
    await appendReference("video[]", source, "mp4", index);
}
for (const [index, source] of audios.entries()) {
    await appendReference("audio[]", source, "mp3", index);
}

const requestOptions = options.submissionKey ? { headers: { "Idempotency-Key": options.submissionKey } } : undefined;
const body = await taskData(utils.http.post("/videos", form, requestOptions), taskIdOf);
const id = taskIdOf(body);
if (!id) throw new Error("MODEL_RESULT_MISSING");
return { id };`),
};
