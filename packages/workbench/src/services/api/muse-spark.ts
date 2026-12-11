import type { ModelMessage } from "ai";
import type { ModelExecutionConfig } from "@infinite-canvas/shared/model-execution";

export const museSparkChatNotice = "Muse Spark 提供文字聊天。要操作画布，请在 MCP 标签使用 Codex，或选择支持工具调用的模型。";

export function isNativeMuseText(model: string | undefined, baseUrl: string | undefined) {
    if (model !== "muse-spark" || !baseUrl || !URL.canParse(baseUrl)) return false;
    const url = new URL(baseUrl);
    return url.origin === globalThis.location?.origin && /^\/cw\/muse\/v1\/?$/.test(url.pathname)
        && !url.username && !url.password && !url.search && !url.hash;
}

export function isLocalMuseSpark(model: string | undefined, baseUrl: string | undefined) {
    if (model?.toLowerCase() !== "muse-spark" || !baseUrl || !URL.canParse(baseUrl)) return false;
    const url = new URL(baseUrl);
    return url.origin === globalThis.location?.origin && /^\/cw\/bridge\/(old|new)\/v1\/?$/.test(url.pathname)
        && !url.username && !url.password && !url.search && !url.hash;
}

const sparkErrors: Record<string, string> = {
    MUSE_SPARK_OFFLINE: "Muse Spark 的本机线路暂不可用。请在服务中心检查对应的 Muse 线路，再回到聊天重试。",
    MUSE_SPARK_AUTH: "Muse Spark 的本机线路拒绝了请求。请在服务中心检查 Muse 账号连接。",
    MUSE_SPARK_LIMIT: "Muse Spark 暂时达到请求限制，请稍后重试。",
    MUSE_SPARK_RESPONSE: "Muse Spark 没有返回完整的文字回复。请重试或检查本机线路。",
    MUSE_SPARK_REQUEST: "Muse Spark 未能完成文字请求。请在服务中心检查线路，或缩短本次输入后重试。",
    MUSE_SPARK_TEXT_ONLY: "Muse Spark 支持文字聊天。请移除本次参考图，或选择支持参考图的模型。",
    MUSE_SPARK_COMPACT: "Muse Spark 当前提供文字聊天。可以开启新对话，或切换模型后再整理上下文。",
};

export function getMuseSparkError(error: unknown) {
    if (error instanceof NativeMuseTextError) return error.message;
    return error instanceof Error && Object.hasOwn(sparkErrors, error.message) ? sparkErrors[error.message] : undefined;
}

export class NativeMuseTextError extends Error {}

type NativeTextReceipt = {
    id?: string;
    status?: string;
    text?: string;
    message?: string;
    thread_url?: string;
    error?: { message?: string };
};

export async function requestNativeMuseText(prompt: string, signal?: AbortSignal): Promise<string> {
    const path = "/cw/muse/v1/text";
    let receipt: NativeTextReceipt | undefined;
    let id: string | undefined;
    const errorWithThread = (message: string) => {
        const link = receipt?.thread_url;
        const safeLink = link && /^https:\/\/muse\.ai\/thread\/(?!new$)[\w-]{1,120}$/.test(link) ? link : undefined;
        return new NativeMuseTextError(safeLink ? `${message} 原 Muse 对话：${safeLink}` : message);
    };
    try {
        signal?.throwIfAborted();
        const response = await fetch(path, {
            method: "POST", redirect: "error", signal,
            headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
            body: JSON.stringify({ prompt }),
        });
        receipt = await response.json() as NativeTextReceipt;
        id = receipt.id;
        if (!response.ok) throw errorWithThread(receipt.error?.message || "本机 Muse 文字服务未就绪，请检查默认账号。");
        if (!id || !/^[a-f0-9-]{36}$/i.test(id)) throw errorWithThread("Muse 文字提交回执无效，请在授权窗口核对。");
        // 与本机视频采用相同的查询间隔和等待窗口。查询只读取已提交任务。
        for (let attempt = 0; attempt <= 120; attempt += 1) {
            signal?.throwIfAborted();
            if (receipt.status === "completed" && typeof receipt.text === "string" && receipt.text.trim()) return receipt.text.trim();
            if (!["queued", "submitting", "running"].includes(receipt.status ?? "")) {
                throw errorWithThread(receipt.message || "Muse 没有返回完整的文字，请核对原对话。");
            }
            if (attempt === 120) break;
            await new Promise<void>(resolve => setTimeout(resolve, 2500));
            const result = await fetch(`${path}/${id}`, { cache: "no-store", redirect: "error", signal });
            const next = await result.json() as NativeTextReceipt;
            if (!result.ok || next.id !== id) throw errorWithThread(next.error?.message || "Muse 文字任务暂无法查询。");
            receipt = next;
        }
        throw errorWithThread("Muse 仍未返回完整的文字，请到授权窗口查看原任务。");
    } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof NativeMuseTextError) throw error;
        throw errorWithThread(id ? "无法查询原 Muse 文字任务，请到授权窗口核对。" : "无法确认 Muse 是否收到请求，请到授权窗口核对后再试。");
    }
}

type ChatResult = { error?: unknown; choices?: { finish_reason?: string; message?: { content?: unknown }; delta?: { content?: unknown } }[] };

function choiceFrom(payload: ChatResult | null) {
    const choice = payload?.choices?.[0];
    if (payload?.error || choice?.finish_reason === "length" || choice?.finish_reason === "content_filter") {
        throw new Error("MUSE_SPARK_RESPONSE");
    }
    return choice;
}

function parseSparkReply(raw: string, stream: boolean) {
    try {
        if (!stream) {
            const content = choiceFrom(JSON.parse(raw))?.message?.content;
            if (typeof content === "string" && content.trim()) return content;
        } else {
            let text = "";
            let completed = false;
            for (const event of raw.split(/\r?\n\r?\n/)) {
                const data = event.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n").trim();
                if (!data) continue;
                if (data === "[DONE]") { completed = true; break; }
                const choice = choiceFrom(JSON.parse(data));
                if (typeof choice?.delta?.content === "string") text += choice.delta.content;
                if (typeof choice?.message?.content === "string") text = choice.message.content;
                if (choice?.finish_reason === "stop") completed = true;
            }
            if (completed && text.trim()) return text;
        }
    } catch {
        throw new Error("MUSE_SPARK_RESPONSE");
    }
    throw new Error("MUSE_SPARK_RESPONSE");
}

export async function requestMuseSparkChat(config: ModelExecutionConfig, history: ModelMessage[], signal: AbortSignal) {
    signal.throwIfAborted();
    if (!isLocalMuseSpark(config.model, config.baseUrl)) throw new Error("MUSE_SPARK_REQUEST");
    const last = history.findLast(message => message.role === "user");
    if (last && Array.isArray(last.content) && last.content.some(part => part.type !== "text")) throw new Error("MUSE_SPARK_TEXT_ONLY");
    const system = [config.systemPrompt, "你是 Muse Spark 文字助手。用中文回答。你可以协助写作和提出创作建议。你没有画布或生成工具。用户要直接操作画布时，建议他打开 MCP 使用 Codex。"].filter(Boolean).join("\n\n");
    const messages = history.flatMap(message => {
        if (message.role === "tool") return [];
        const content = typeof message.content === "string" ? message.content : message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
        return content.trim() ? [{ role: message.role, content }] : [];
    });
    const target = `${config.baseUrl.replace(/\/$/, "")}/chat/completions`;
    let response: Response;
    try {
        response = await fetch(target, {
            method: "POST", redirect: "error", signal,
            headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
            body: JSON.stringify({ model: config.model, messages: [{ role: "system", content: system }, ...messages], stream: false }),
        });
    } catch {
        signal.throwIfAborted();
        throw new Error("MUSE_SPARK_OFFLINE");
    }
    if (!response.ok) {
        await response.body?.cancel();
        if (response.status >= 500) throw new Error("MUSE_SPARK_OFFLINE");
        if (response.status === 401 || response.status === 403) throw new Error("MUSE_SPARK_AUTH");
        if (response.status === 429) throw new Error("MUSE_SPARK_LIMIT");
        throw new Error("MUSE_SPARK_REQUEST");
    }
    const raw = await response.text();
    signal.throwIfAborted();
    return parseSparkReply(raw, response.headers.get("content-type")?.includes("text/event-stream") === true);
}
