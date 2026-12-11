import { nodeGenerate } from "@infinite-canvas/plugin-sdk/builtin";
import type { CanvasSnapshot, ReadonlyCanvasNode } from "@infinite-canvas/plugin-sdk";
import { parseComposerTokens } from "@infinite-canvas/shared/canvas/config-references";
import { CanvasNodeType } from "@infinite-canvas/shared/canvas/schema/canvas";
import { buildNodeGenerationContext } from "@workbench/components/canvas/canvas-node-generation";
import { getNodeMediaResource } from "@workbench/lib/canvas/canvas-resource-references";
import { executeCommand } from "@workbench/lib/plugins/commands";
import { builtinPlugin } from "@workbench/lib/plugins/registry";
import { canvasFor, pluginProjectBinding } from "@workbench/lib/plugins/runtime";
import { getModelConfigIssue, findGroupModel, isNativeMuseImageSelection, selectableModelsByCapability, useConfigStore } from "@workbench/stores/use-config-store";
import { readLocalConnections, syncLocalMuse } from "../../../../../chongwu/ui/local-bindings";

const museVideoModel = "cw-muse-native::muse-video";
const runningProjects = new Set<string>();

type MediaKind = "image" | "video";
type MediaState = "running" | "complete" | "existing" | "pending" | "failed" | "blocked" | "aborted";
export type CanvasMediaRunResult = { nodeId: string; title: string; state: MediaState; message: string };

type MediaRunOptions = {
    projectId: string;
    nodeIds: readonly string[];
    signal: AbortSignal;
    promptOverrides?: ReadonlyMap<string, string>;
    onProgress?: (result: CanvasMediaRunResult) => void;
};

const promptFor = (node: ReadonlyCanvasNode) => node.metadata?.composerContent ?? node.metadata?.prompt ?? "";
const hasTask = (node: ReadonlyCanvasNode) => !!(node.metadata?.status === "loading" || node.metadata?.webVideoSubmissionId || node.metadata?.webVideoTask || node.metadata?.tasks?.length);

function generationInputs(graph: CanvasSnapshot, node: ReadonlyCanvasNode, prompt: string) {
    const incoming = new Set(graph.connections.filter(edge => edge.toNodeId === node.id).map(edge => edge.fromNodeId));
    const mentioned = parseComposerTokens(prompt).flatMap(token => token.type === "reference" ? [token.nodeId] : []);
    const media = new Map<string, ReadonlyCanvasNode>();
    for (const upstream of graph.nodes) {
        if (!incoming.has(upstream.id) || mentioned.length && !mentioned.includes(upstream.id)) continue;
        const sources = upstream.type === CanvasNodeType.Group
            ? graph.nodes.filter(member => member.metadata?.groupId === upstream.id)
            : [upstream];
        for (const source of sources) {
            if (source.type === CanvasNodeType.Image || node.type === CanvasNodeType.Video && (source.type === CanvasNodeType.Video || source.type === CanvasNodeType.Audio)) {
                media.set(source.id, source);
            }
        }
    }
    return { media: [...media.values()], disconnectedMention: mentioned.some(id => !incoming.has(id)) };
}

function orderedTargets(graph: CanvasSnapshot, targets: ReadonlyCanvasNode[], prompt: (node: ReadonlyCanvasNode) => string, ready: (node: ReadonlyCanvasNode) => boolean) {
    const outstanding = new Set(targets.map(node => node.id));
    const inputs = new Map(targets.map(node => [node.id, ready(node) ? [] : generationInputs(graph, node, prompt(node)).media.map(source => source.id)]));
    const sorted = [...targets].sort((a, b) => Number(a.type === CanvasNodeType.Video) - Number(b.type === CanvasNodeType.Video));
    const ordered: ReadonlyCanvasNode[] = [];
    while (outstanding.size) {
        const next = sorted.find(node => outstanding.has(node.id) && !inputs.get(node.id)!.some(id => outstanding.has(id)));
        if (!next) break;
        ordered.push(next);
        outstanding.delete(next.id);
    }
    return { ordered, blocked: sorted.filter(node => outstanding.has(node.id)) };
}

function isMuseVideoSelection(model: string) {
    if (model === museVideoModel || model === "muse-video" || /^cw-(?:old|new)-native::muse-video(?:-.+)?$/.test(model)) return true;
    const resolved = findGroupModel(useConfigStore.getState().config, model);
    return resolved?.channel.id === "cw-muse" && resolved.model?.name === "muse-video";
}

function nativeMuseModelConfigured() {
    const resolved = findGroupModel(useConfigStore.getState().config, museVideoModel);
    return resolved?.channel.id === "cw-muse" && resolved.channel.baseUrl.replace(/\/$/, "") === location.origin + "/cw/muse/v1" &&
        resolved.model?.scriptId === "chongwu-muse-video";
}

function imageModelFor(model?: string) {
    const { config } = useConfigStore.getState();
    const selected = model || config.imageModel;
    if (selected) {
        const issue = getModelConfigIssue(config, selected);
        if (findGroupModel(config, selected)?.model?.capability !== "image" || issue) {
            throw new Error("图片模型未就绪。请在图片节点选择已配置的图片模型。" + (issue ? " " + issue.message : ""));
        }
        return selected;
    }
    const available = selectableModelsByCapability(config, "image")
        .filter(value => findGroupModel(config, value)?.group.id !== "cw-codex-native" && !isNativeMuseImageSelection(config, value) && !getModelConfigIssue(config, value));
    if (available.length === 1) return available[0];
    if (available.length > 1) throw new Error("有多个可用图片模型。请在图片节点选择模型后再运行。");
    throw new Error("画布尚无可用图片模型。请在「设置 → 渠道」配置图片模型，或先在图片节点上传参考图。");
}

function inputSignature(graph: CanvasSnapshot, node: ReadonlyCanvasNode, prompt: string) {
    const data = node.metadata;
    const options = [node.type, promptFor(node), data?.model, data?.size, data?.count, data?.quality, data?.background,
        data?.seconds, data?.videoMode, data?.vquality, data?.generateAudio, data?.watermark];
    const incoming = graph.connections.filter(edge => edge.toNodeId === node.id).map(edge => edge.fromNodeId);
    return JSON.stringify([options, incoming, generationInputs(graph, node, prompt).media.map(source => source.id)]);
}

export function isCanvasMediaGenerationRunning(projectId: string) {
    return runningProjects.has(projectId);
}

/** Run only the approved existing nodes. Canvas generation owns the remote request, polling and result attachment. */
export async function runCanvasMediaGeneration({ projectId, nodeIds, signal, promptOverrides, onProgress }: MediaRunOptions): Promise<CanvasMediaRunResult[]> {
    const binding = pluginProjectBinding;
    if (binding?.projectId !== projectId) throw new Error("画布已经切换，请在当前画布重新发送生成指令。");
    signal.throwIfAborted();
    const source = { kind: "agent" } as const;
    const canvas = canvasFor(builtinPlugin.scope, source, undefined, binding);
    const initial = canvas.getSnapshot();
    const ids = [...new Set(nodeIds)];
    if (!ids.length) return [];
    const getPrompt = (node: ReadonlyCanvasNode) => promptOverrides?.get(node.id) ?? promptFor(node);
    const targets = ids.map(id => {
        const node = initial.nodes.find(item => item.id === id);
        if (!node || node.type !== CanvasNodeType.Image && node.type !== CanvasNodeType.Video) {
            throw new Error("生成计划包含不存在的节点或非图片、视频节点。");
        }
        return node;
    });
    const resultFor = (node: ReadonlyCanvasNode, state: MediaState, message: string): CanvasMediaRunResult => ({ nodeId: node.id, title: node.title, state, message });
    if (runningProjects.has(projectId)) return targets.map(node => resultFor(node, "pending", "此画布已有 Agent 生成计划正在运行。"));
    const results: CanvasMediaRunResult[] = [];
    const record = (result: CanvasMediaRunResult) => {
        if (result.state !== "running") results.push(result);
        onProgress?.(result);
    };
    const undoController = new AbortController();
    const unsubscribe = canvas.on("document.committed", event => {
        if (event.operation !== "transact") undoController.abort();
    });
    const operation = AbortSignal.any([signal, canvas.signal, undoController.signal]);
    const assertCurrent = () => {
        operation.throwIfAborted();
        if (pluginProjectBinding !== binding) throw new Error("画布已经切换。");
    };
    const current = (id: string) => canvas.getSnapshot().nodes.find(item => item.id === id);
    const hasMedia = (node: ReadonlyCanvasNode) => getNodeMediaResource(node, undefined, canvas.scope, "execute")?.kind === node.type;
    const ready = (node: ReadonlyCanvasNode) => !hasTask(node) && hasMedia(node);
    let museCheck: Promise<string> | undefined;
    const checkMuse = () => museCheck ??= (async () => {
        const status = await readLocalConnections().catch(() => undefined);
        assertCurrent();
        if (!status?.services.muse?.online) throw new Error(status ? "请在「设置 → 渠道 → Muse 账号」授权默认账号。" : "崇伍本机 Muse 服务暂时无法连接。");
        if (!nativeMuseModelConfigured()) await syncLocalMuse(status);
        if (!nativeMuseModelConfigured()) throw new Error("崇伍本机 Muse 视频模型尚未同步。请在「设置 → 渠道」重新检测。");
        const issue = getModelConfigIssue(useConfigStore.getState().config, museVideoModel);
        if (issue) throw new Error(issue.message);
        return museVideoModel;
    })();

    async function generate(original: ReadonlyCanvasNode): Promise<CanvasMediaRunResult> {
        const { id, type } = original;
        const mode = type as MediaKind;
        const report = (state: MediaState, message: string) => resultFor(original, state, message);
        const preserveExisting = (candidate: ReadonlyCanvasNode) => {
            if (hasTask(candidate)) return report("pending", "已有原任务，请在画布节点查看或恢复该任务。");
            if (ready(candidate)) return report("existing", "保留节点中已有的素材。");
            const data = candidate.metadata;
            if (data?.status === "error") {
                const knownNotSubmitted = mode === "video" && isMuseVideoSelection(data.model ?? "") && data.errorDetails?.includes("画布未提交任务。");
                if (!knownNotSubmitted) return report("failed", `已有一次失败或未确认的提交。请先在节点中检查。 ${data.errorDetails ?? ""}`.trim());
            }
        };
        const snapshot = canvas.getSnapshot();
        const node = snapshot.nodes.find(item => item.id === id);
        const prompt = getPrompt(original);
        if (!node || inputSignature(snapshot, node, prompt) !== inputSignature(initial, original, prompt)) return report("blocked", "节点或参考连接已改变，请重新发送生成指令。");
        const existing = preserveExisting(node);
        if (existing) return existing;
        const inputs = generationInputs(snapshot, node, prompt);
        if (inputs.disconnectedMention) return report("blocked", "提示词引用了未连到此节点的素材。");
        const missing = inputs.media.filter(upstream => !ready(upstream));
        if (missing.length) return report("blocked", `请先完成上游素材「${missing.map(item => item.title).join("、")}」。`);
        const context = buildNodeGenerationContext(id, snapshot.nodes, snapshot.connections, prompt, canvas.scope);
        if (!context.prompt.trim()) return report("blocked", "请在节点中填写生成提示词，或连入有效的上游文本。");

        const selectedModel = node.metadata?.model;
        if (mode === "video" && selectedModel && !isMuseVideoSelection(selectedModel)) return report("blocked", "请在视频节点选择本机 Muse 视频模型。");
        const model = mode === "image" ? imageModelFor(selectedModel) : await checkMuse();
        assertCurrent();
        const latest = canvas.getSnapshot();
        const target = latest.nodes.find(item => item.id === id);
        if (!target || inputSignature(latest, target, prompt) !== inputSignature(snapshot, node, prompt) ||
            generationInputs(latest, target, prompt).media.some(upstream => !ready(upstream))) {
            return report("blocked", "生成参数或上游素材已改变，请重新发送生成指令。");
        }
        const currentResult = preserveExisting(target);
        if (currentResult) return currentResult;
        const setCount = mode === "image" && !target.metadata?.count;
        if (target.metadata?.model !== model || setCount) {
            await canvas.transact([{ type: "update_node", id, metadata: { model, ...(setCount && { count: 1 }) } }], { signal: operation });
        }
        assertCurrent();
        const beforeSubmit = current(id);
        if (!beforeSubmit || beforeSubmit.type !== mode) return report("blocked", "节点已经改变，请重新发送生成指令。");
        const currentSubmission = preserveExisting(beforeSubmit);
        if (currentSubmission) return currentSubmission;

        record(report("running", mode === "image" ? "正在生成图片。" : "正在通过 Muse 生成视频。"));
        let failure: unknown;
        try {
            await executeCommand(nodeGenerate, { nodeId: id, mode, prompt, openPanel: false }, { scope: canvas.scope, signal: operation, source });
        } catch (error) { failure = error; }
        assertCurrent();
        const after = current(id);
        if (!after) return report("aborted", "节点已移除，未继续执行其后续步骤。");
        await canvas.flush();
        if (ready(after)) return report("complete", "成品已写回原画布节点。");
        const taskMessage = after.metadata?.webVideoMessage;
        if (hasTask(after)) return report("pending", typeof taskMessage === "string" ? taskMessage : "任务仍保留在画布节点，请查看或恢复原任务。");
        return report("failed", after.metadata?.errorDetails || (failure instanceof Error ? failure.message : "生成未返回可用素材。"));
    }

    runningProjects.add(projectId);
    try {
        const { ordered, blocked } = orderedTargets(initial, targets, getPrompt, ready);
        for (const node of ordered) {
            try {
                assertCurrent();
                record(await generate(node));
            } catch (error) {
                const aborted = operation.aborted || pluginProjectBinding !== binding;
                record(resultFor(node, aborted ? "aborted" : "failed", aborted
                    ? "已停止此计划的等待及后续提交。已提交的原任务请在节点查看。"
                    : error instanceof Error ? error.message : "生成失败，请查看节点状态。"));
            }
        }
        for (const node of blocked) record(resultFor(node, "blocked", "上游素材存在循环依赖，请检查节点连线。"));
        return results;
    } finally {
        unsubscribe();
        runningProjects.delete(projectId);
    }
}
