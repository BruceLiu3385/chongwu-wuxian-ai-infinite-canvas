import { useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ClipboardPaste, FileText, Table2, Upload } from "lucide-react";
import type { CanvasNodeContentProps } from "@infinite-canvas/plugin-sdk";
import { canvasFocusNode } from "@infinite-canvas/plugin-sdk/builtin";
import { PluginError } from "@infinite-canvas/shared/plugins";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { NOVEL_NODE_TYPES, type CanvasNodeMetadata } from "@infinite-canvas/shared/canvas/schema/canvas";
import { hostActions } from "@workbench/lib/canvas/host-actions";
import { ModelPicker } from "@workbench/components/model-picker";
import { resolveModelForCapability, useConfigStore } from "@workbench/stores/use-config-store";
import { NOVEL_STAGES, novelStages } from "@workbench/lib/canvas/novel-graph";
import { resolveNovelSeries } from "@workbench/lib/canvas/novel-series";
import { novelSeriesReadiness } from "@workbench/lib/canvas/novel-series-media";
import { useNovelProgress } from "@workbench/lib/canvas/novel-pipeline";
import { defaultNovelTextProvider, findNovelChapters, MAX_NOVEL_SHOTS, MAX_NOVEL_SOURCE_CHARS, readNovelFile, type NovelTextProvider } from "@workbench/lib/canvas/novel-script";
import { formatNovelScreenplay, parseNovelScreenplay } from "@workbench/lib/canvas/novel-screenplay";
import { ScreenplayDialog, StoryboardDialog } from "./novel-production-dialogs";
import { NovelChapterSetup } from "./novel-series";

const field = "w-full min-w-0 rounded-md border border-border bg-background px-2.5 py-1.5 text-sm text-foreground";

function sectionChoices(text: string) {
    const chapters = findNovelChapters(text);
    const ranges = chapters.length > 1 && text.length <= MAX_NOVEL_SOURCE_CHARS
        ? [{ title: "全文", start: 0, end: text.length }, ...chapters] : chapters;
    return ranges.flatMap(section => {
        const count = Math.ceil((section.end - section.start) / MAX_NOVEL_SOURCE_CHARS);
        return Array.from({ length: count }, (_, index) => {
            const start = section.start + index * MAX_NOVEL_SOURCE_CHARS;
            const end = Math.min(section.end, start + MAX_NOVEL_SOURCE_CHARS);
            return { title: count > 1 ? `${section.title}（${index + 1}/${count}）` : section.title, start, end };
        });
    });
}
const rangeValue = (section: { start: number; end: number }) => `${section.start}:${section.end}`;

export function NovelWorkflowContent({ ctx }: CanvasNodeContentProps) {
    const graph = useSyncExternalStore(ctx.subscribe, ctx.getSnapshot);
    const stage = novelStages.find(key => NOVEL_NODE_TYPES[key] === ctx.node.type);
    const metadata = ctx.node.metadata;
    const note = useNovelProgress(state => state.runs[graph.projectId]);
    const config = useConfigStore(state => state.config);
    const [error, setError] = useState("");
    const [sourceLoading, setSourceLoading] = useState(false);
    const [pasteHint, setPasteHint] = useState(false);
    const [documentOpen, setDocumentOpen] = useState(false);
    const fileInput = useRef<HTMLInputElement>(null);
    const sourceEditor = useRef<HTMLTextAreaElement>(null);
    const text = metadata?.content ?? "";
    const sections = useMemo(() => stage === "source" ? sectionChoices(text) : [], [stage, text]);
    const range = metadata?.novelInput;
    const activeSection = sections.find(item => item.start === range?.start && item.end === range?.end);
    const nodeId = ctx.node.id;
    const busy = !!note?.active;
    const series = resolveNovelSeries(graph, nodeId);
    const seriesIssue = novelSeriesReadiness(series);
    const textProvider = metadata?.novelTextProvider ?? defaultNovelTextProvider;
    const imageProvider = metadata?.novelImageProvider ?? "channel";
    const progress = note && (note.stageId === nodeId || note.rootId === nodeId) ? note : undefined;
    const upstream = graph.connections.filter(edge => edge.toNodeId === nodeId);
    const connected = new Set(graph.connections.filter(edge => edge.fromNodeId === nodeId).map(edge => edge.toNodeId));
    const outputs = graph.nodes.filter(node => connected.has(node.id) && node.metadata?.novelOrigin?.stageId === nodeId);
    const delivered = outputs.filter(node => node.metadata?.status === "success" || node.metadata?.storageKey || node.metadata?.content).length;
    const shots = metadata?.novelShots;
    const screenplay = metadata?.novelScreenplay;
    const shotNodes = graph.nodes.filter(node => connected.has(node.id) && node.type === NOVEL_NODE_TYPES.shot &&
        node.metadata?.novelShotCard?.storyboardId === nodeId)
        .sort((a, b) => a.metadata!.novelShotCard!.index - b.metadata!.novelShotCard!.index);
    const legacyImage = graph.nodes.find(node => connected.has(node.id) && node.type === NOVEL_NODE_TYPES.images);
    const legacyVideo = legacyImage && graph.nodes.find(node => node.type === NOVEL_NODE_TYPES.videos &&
        graph.connections.some(edge => edge.fromNodeId === legacyImage.id && edge.toNodeId === node.id));
    const boardImageProvider = metadata?.novelImageProvider ?? legacyImage?.metadata?.novelImageProvider ?? "channel";
    const update = async (patch: CanvasNodeMetadata, persist = false) => {
        try {
            await ctx.updateMetadata(patch);
            if (persist) await ctx.plugin.canvas().flush();
        } catch (cause) {
            if (!ctx.scope.signal.aborted) setError(cause instanceof Error ? cause.message : "画布节点暂时无法保存。");
        }
    };
    if (!stage) return null;

    async function saveText(value: string, name?: string, persist = false) {
        const initial = sectionChoices(value)[0];
        const changed = value !== text || initial?.start !== range?.start || initial?.end !== range?.end;
        await update({ content: value, novelInput: initial ? { fileName: name, start: initial.start, end: initial.end } : undefined,
            ...(changed && { novelChapterCast: undefined }) }, persist);
    }

    async function importSource(file: File) {
        setError("");
        setPasteHint(false);
        setSourceLoading(true);
        try {
            const value = await readNovelFile(file, ctx.scope.signal);
            await saveText(value, file.name, true);
        } catch (cause) {
            if (!ctx.scope.signal.aborted) setError(cause instanceof Error ? cause.message : "无法读取这份小说。");
        } finally {
            setSourceLoading(false);
        }
    }

    function editSource(value: string, persist = false) {
        setError("");
        setPasteHint(false);
        return saveText(value, range?.fileName, persist);
    }

    function insertPastedText(editor: HTMLTextAreaElement, value: string) {
        editor.setRangeText(value, editor.selectionStart, editor.selectionEnd, "end");
        return editSource(editor.value, true);
    }

    async function pasteSource() {
        const editor = sourceEditor.current;
        if (!editor) return;
        editor.focus({ preventScroll: true });
        setError("");
        setPasteHint(false);
        try {
            const value = await navigator.clipboard.readText();
            if (!value || !editor.isConnected || editor.disabled) {
                setPasteHint(!value);
                return;
            }
            await insertPastedText(editor, value);
        } catch {
            if (editor.isConnected && !editor.disabled) {
                editor.focus({ preventScroll: true });
                setPasteHint(true);
            }
        }
    }

    async function run(mode: "node" | "text" | "all") {
        setError("");
        const textChannel = { muse: "本机 Muse", codex: "本机 Codex", channel: "渠道文本模型" }[textProvider];
        if (mode === "all" && !window.confirm(`运行整条流程会使用 ${textChannel} 以及设定的图片、视频模型，可能使用对应额度。已完成的同一镜头会保留。继续吗？`)) return;
        try {
            await ctx.plugin.canvas().flush();
            await hostActions.nodeRunNovelStage({ nodeId, mode }, ctx.scope.signal);
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : "暂时无法开始。");
        }
    }

    async function work(action: () => Promise<unknown>) {
        setError("");
        try {
            await action();
        } catch (cause) {
            if (ctx.scope.signal.aborted) return;
            const error = cause instanceof PluginError && cause.cause instanceof Error ? cause.cause : cause;
            setError(error instanceof Error ? error.message : "本次操作未完成。");
        }
    }

    async function prepareImages() {
        await work(() => hostActions.nodePrepareNovelImages({ nodeId }, ctx.scope.signal));
    }

    const buttons = { source: "生成改编剧本", screenplay: "重新生成剧本", storyboard: "生成分镜", images: "生成分镜图", videos: "生成视频片段" };
    return <div data-novel-stage={stage} data-canvas-editor data-canvas-no-zoom data-canvas-shortcuts-ignore
        className="flex h-full w-full min-h-0 flex-col gap-3 overflow-auto rounded-[inherit] bg-card p-4 text-card-foreground nodrag"
        onPointerDown={event => { if (event.target instanceof Element && event.target.closest("button,input,select,textarea,label,details")) event.stopPropagation(); }}
        onMouseDown={event => { if (event.target instanceof Element && event.target.closest("button,input,select,textarea,label,details")) event.stopPropagation(); }}>
        <h3 className="font-semibold">{NOVEL_STAGES[stage]}</h3>
        {(stage === "source" || stage === "storyboard" || stage === "screenplay" && series) &&
            <NovelChapterSetup ctx={ctx} stage={stage} busy={busy || sourceLoading} hasText={stage === "source" && !!text.trim()} />}
        {stage === "source" && <>
            {defaultNovelTextProvider === "codex" && <label className="grid gap-1 text-xs">
                剧本与分镜来源
                <select className={field} value={textProvider} disabled={busy}
                    onChange={event => void update({ novelTextProvider: event.currentTarget.value as NovelTextProvider }, true)}>
                    <option value="muse">本机 Muse 账号</option>
                    <option value="codex">本机 Codex</option>
                    <option value="channel">渠道文本模型</option>
                </select>
            </label>}
            <input ref={fileInput} type="file" hidden aria-label="导入小说" accept=".txt,.md,text/plain,text/markdown" disabled={busy || sourceLoading}
                onChange={event => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = "";
                    if (file) void importSource(file);
                }} />
            <div className="flex flex-wrap items-center gap-2">
                <Button type="button" variant="outline" size="sm" disabled={busy || sourceLoading} onClick={() => fileInput.current?.click()}>
                    <Upload />{sourceLoading ? "正在读取…" : "选择小说文件"}
                </Button>
                <Button type="button" variant="ghost" size="sm" disabled={busy || sourceLoading} onClick={() => void pasteSource()}>
                    <ClipboardPaste />粘贴正文
                </Button>
            </div>
            <p className="select-text break-all text-xs text-muted-foreground">{range?.fileName ?? "支持 TXT 和 Markdown 文件"}</p>
            {pasteHint && <p role="status" className="text-xs text-muted-foreground">可在正文框内按 Ctrl+V 粘贴。</p>}
            <label className="grid gap-1 text-xs">小说正文
                <textarea ref={sourceEditor} className={`${field} select-text`} rows={7} value={text} disabled={busy || sourceLoading}
                    placeholder="在这里输入或粘贴正文" onPaste={event => {
                        const value = event.clipboardData.getData("text/plain");
                        if (!value) return;
                        event.preventDefault();
                        event.stopPropagation();
                        void insertPastedText(event.currentTarget, value);
                    }}
                    onChange={event => { void editSource(event.currentTarget.value); }} />
            </label>
            {!!sections.length && <>
                <label className="grid gap-1 text-xs">改编范围
                    <select aria-label="改编范围" className={field} disabled={busy || sourceLoading} value={rangeValue(activeSection ?? sections[0])}
                        onChange={event => {
                            const section = sections.find(item => rangeValue(item) === event.target.value);
                            if (section) void update({ novelInput: { fileName: range?.fileName, start: section.start, end: section.end },
                                novelChapterCast: undefined }, true);
                        }}>
                        {sections.map(item => <option key={rangeValue(item)} value={rangeValue(item)}>{item.title}</option>)}
                    </select>
                </label>
                <p className="text-xs text-muted-foreground">全文 {text.length.toLocaleString()} 字符 · 本次改编 {((activeSection ?? sections[0]).end - (activeSection ?? sections[0]).start).toLocaleString()} 字符</p>
            </>}
            <details className="rounded-md border border-border px-2.5 py-2">
                <summary className="cursor-pointer text-xs font-medium">创作要求</summary>
                <fieldset disabled={busy} className="mt-2 grid gap-2 text-xs">
                    <label className="grid gap-1">剧本改编要求
                        <textarea className={field} rows={2} maxLength={2000} value={metadata?.novelPlan?.screenplayInstructions ?? ""}
                            placeholder="需保留的情节、表演风格或对白要求"
                            onChange={event => void update({ novelPlan: { ...metadata?.novelPlan, screenplayInstructions: event.target.value } })} />
                    </label>
                    <label className="grid gap-1">分镜拍摄要求
                        <textarea className={field} rows={2} maxLength={2000} value={metadata?.novelPlan?.storyboardInstructions ?? ""}
                            placeholder="总时长、节奏、视觉风格或声音要求"
                            onChange={event => void update({ novelPlan: { ...metadata?.novelPlan, storyboardInstructions: event.target.value } })} />
                    </label>
                    <label className="grid gap-1">计划镜头数
                        <select className={field} value={metadata?.novelPlan?.shotCount ?? 4}
                            onChange={event => void update({ novelPlan: { ...metadata?.novelPlan, shotCount: Number(event.target.value) } })}>
                            {Array.from({ length: MAX_NOVEL_SHOTS }, (_, index) => <option key={index} value={index + 1}>{index + 1}</option>)}
                        </select>
                    </label>
                </fieldset>
            </details>
        </>}
        {(stage === "screenplay" || stage === "storyboard") && <label className="grid gap-1 text-xs">
            {stage === "screenplay" ? "改编要求" : "分镜要求"}
            <input className={field} value={metadata?.novelInstructions ?? ""} disabled={busy}
                onChange={event => void update({ novelInstructions: event.target.value })} />
        </label>}
        {stage === "screenplay" && (screenplay ? <section aria-label="剧本概览" className="space-y-2 rounded-md border border-border p-2.5">
            <h4 className="break-words text-sm font-semibold">{screenplay.title}</h4>
            <p className="line-clamp-3 break-words text-xs text-muted-foreground">{screenplay.logline}</p>
            <p className="text-xs text-muted-foreground">{screenplay.scenes.length} 场 · {screenplay.characters.length} 人</p>
            <ol className="space-y-1 text-xs">
                {screenplay.scenes.slice(0, 3).map(scene => <li className="truncate" key={scene.sceneNumber}>
                    第 {scene.sceneNumber} 场 · {scene.environment} · {scene.location} · {scene.time}
                </li>)}
            </ol>
            <Button type="button" variant="outline" size="sm" onClick={() => setDocumentOpen(true)}><FileText />查看剧本</Button>
            {documentOpen && <ScreenplayDialog screenplay={screenplay} disabled={busy} onClose={() => setDocumentOpen(false)}
                onSave={async next => {
                    const script = parseNovelScreenplay(JSON.stringify(next));
                    await ctx.updateMetadata({ novelScreenplay: script, content: formatNovelScreenplay(script) });
                    await ctx.plugin.canvas().flush();
                }} />}
        </section> : text.trim() ? <label className="grid gap-1 text-xs">剧本正文
            <textarea className={field} rows={8} value={text} disabled={busy}
                onChange={event => void update({ content: event.target.value })} />
        </label> : <p className="text-sm text-muted-foreground">生成后在此查看场次、人物、动作、对白和旁白。</p>)}
        {stage === "storyboard" && <>
            <label className="grid gap-1 text-xs">镜头数
                <select aria-label="镜头数" className={field} value={metadata?.novelShotCount ?? 4} disabled={busy}
                    onChange={event => void update({ novelShotCount: Number(event.target.value) })}>
                    {Array.from({ length: MAX_NOVEL_SHOTS }, (_, index) => <option key={index} value={index + 1}>{index + 1}</option>)}
                </select>
            </label>
            {!!shots?.length && <>
                <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span>{shots.length} 镜 · {shots.reduce((total, shot) => total + shot.seconds, 0)} 秒</span>
                    {(metadata?.novelShotCount ?? 4) !== shots.length && <span>重新生成后更新数量</span>}
                </div>
                <Button type="button" variant="outline" size="sm" className="self-start" onClick={() => setDocumentOpen(true)}><Table2 />查看分镜表</Button>
                {documentOpen && <StoryboardDialog shots={shots} shotNodes={shotNodes} series={series} onClose={() => setDocumentOpen(false)}
                    onFocus={id => {
                        setDocumentOpen(false);
                        void work(() => ctx.commands.execute(canvasFocusNode, { nodeId: id }, { scope: ctx.scope }));
                    }} />}
                {shotNodes.length > 0 && <div className="flex flex-wrap gap-1.5">
                    {shotNodes.map(node => <Button key={node.id} type="button" variant="outline" size="sm" title={node.title}
                        className="max-w-full justify-start" onClick={() => void work(() =>
                            ctx.commands.execute(canvasFocusNode, { nodeId: node.id }, { scope: ctx.scope }))}>
                        <span className="truncate">{node.title}</span>
                    </Button>)}
                </div>}
            </>}
            <details className="rounded-md border border-border px-2.5 py-2">
                <summary className="cursor-pointer text-xs font-medium">媒体模型</summary>
                <fieldset disabled={busy} className="mt-2 grid gap-2 text-xs">
                    {series?.series ? <p className="text-muted-foreground">分镜图模型、画幅和分辨率由「系列设定」统一提供。</p>
                        : defaultNovelTextProvider === "codex" && <label className="grid gap-1">图片来源
                        <select className={field} value={boardImageProvider} onChange={event =>
                            void update({ novelImageProvider: event.currentTarget.value === "codex" ? "codex" : "channel" }, true)}>
                            <option value="channel">渠道图片模型</option>
                            <option value="codex">本机 Codex 生图</option>
                        </select>
                    </label>}
                    {!series?.series && boardImageProvider === "channel" && <div className="grid gap-1">
                        <span>分镜图模型</span>
                        <ModelPicker config={config} capability="image" fullWidth onChange={model => void update({ novelImageModel: model }, true)}
                            value={resolveModelForCapability(config, metadata?.novelImageModel ?? legacyImage?.metadata?.model, "image")} />
                    </div>}
                    <div className="grid gap-1">
                        <span>视频片段模型</span>
                        <ModelPicker config={config} capability="video" fullWidth onChange={model => void update({ novelVideoModel: model }, true)}
                            value={resolveModelForCapability(config, metadata?.novelVideoModel ?? legacyVideo?.metadata?.model, "video")} />
                    </div>
                </fieldset>
            </details>
        </>}
        {(stage === "images" || stage === "videos") && <>
            <p className="text-sm text-muted-foreground">{stage === "images" ? "每个镜头对应一个普通图片节点，可查看提示词、上传图片或批量生图。" : "每个视频节点连接对应的分镜图，使用该镜头的视频提示词生成。"}</p>
            {stage === "images" && series?.series && <p className="text-xs text-muted-foreground">分镜图使用「系列设定」的首帧规格。</p>}
            {stage === "images" && !series?.series && defaultNovelTextProvider === "codex" && <label className="grid gap-1 text-xs">
                图片来源
                <select className={field} value={imageProvider} disabled={busy}
                    onChange={event => {
                        const provider = event.currentTarget.value === "codex" ? "codex" : "channel";
                        setError("");
                        void update({ novelImageProvider: provider }, true);
                    }}>
                    <option value="channel">渠道图片模型</option>
                    <option value="codex">本机 Codex 生图</option>
                </select>
            </label>}
            {(stage === "videos" || !series?.series && imageProvider === "channel") && <fieldset disabled={busy} className="grid gap-1 text-xs">
                <legend>{stage === "images" ? "分镜图模型" : "视频片段模型"}</legend>
                <ModelPicker config={config} capability={stage === "images" ? "image" : "video"} fullWidth
                    value={resolveModelForCapability(config, metadata?.model, stage === "images" ? "image" : "video")}
                    onChange={model => { if (!busy) void update({ model }, true); }} />
            </fieldset>}
            {!!outputs.length && <p className="text-xs text-muted-foreground">已完成 {delivered} / {outputs.length}</p>}
        </>}
        {(error || progress) &&
            <p role={error || progress?.error ? "alert" : "status"} className="whitespace-pre-wrap break-words text-sm">{error || progress?.message}</p>}
        {seriesIssue && !progress?.active && <p role="status" className="break-words text-xs text-muted-foreground">{seriesIssue}</p>}
        <div className="mt-auto flex flex-wrap gap-2">
            {stage === "source" && <>
                <Button type="button" variant="outline" size="sm" disabled={busy || !!seriesIssue || sourceLoading || !text.trim()}
                    onClick={() => void run("text")}>生成剧本和分镜</Button>
                <Button type="button" variant="outline" size="sm" disabled={busy || !!seriesIssue || sourceLoading || !text.trim()}
                    onClick={() => void run("all")}>运行整条流程</Button>
            </>}
            {stage === "screenplay" && !!text.trim() && <Button type="button" variant="outline" size="sm" disabled={busy}
                onClick={() => void work(() => hostActions.nodePrepareNovelStoryboard({ nodeId }, ctx.scope.signal))}>准备分镜脚本</Button>}
            {stage === "storyboard" && !!shots?.length && <>
                <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void prepareImages()}>展开镜头</Button>
                <Button type="button" variant="outline" size="sm" disabled={busy || !!seriesIssue} onClick={() => void work(() =>
                    hostActions.nodeRunNovelBatch({ nodeId, kind: "image" }, ctx.scope.signal))}>批量生成分镜图</Button>
                <Button type="button" variant="outline" size="sm" disabled={busy || !!seriesIssue} onClick={() => void work(() =>
                    hostActions.nodeRunNovelBatch({ nodeId, kind: "video" }, ctx.scope.signal))}>批量生成视频</Button>
            </>}
            {stage === "images" && <Button type="button" variant="outline" size="sm" disabled={busy || upstream.length === 0}
                onClick={() => void prepareImages()}>准备图片节点</Button>}
            <Button type="button" size="sm" disabled={busy || !!seriesIssue || (stage === "source" ? sourceLoading || !text.trim() : upstream.length === 0)}
                onClick={() => void run("node")}>{buttons[stage]}</Button>
        </div>
    </div>;
}
