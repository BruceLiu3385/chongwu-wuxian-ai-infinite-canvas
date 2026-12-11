import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { Clapperboard, Copy, ImageIcon, MapPin, Package, Pencil, Plus, Trash2, Upload, Video } from "lucide-react";
import type { CanvasNodeContentProps, ReadonlySnapshot } from "@infinite-canvas/plugin-sdk";
import { canvasFocusNode, nodePreviewImage } from "@infinite-canvas/plugin-sdk/builtin";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { CanvasNodeType, NOVEL_NODE_TYPES, type CanvasNovelShot } from "@infinite-canvas/shared/canvas/schema/canvas";
import { PluginError } from "@infinite-canvas/shared/plugins";
import { ImageThumbnail } from "@workbench/components/image-thumbnail";
import { CanvasDialog } from "@workbench/components/canvas/canvas-dialog";
import { ModelPicker } from "@workbench/components/model-picker";
import { getNodeMediaResource } from "@workbench/lib/canvas/canvas-resource-references";
import { hostActions } from "@workbench/lib/canvas/host-actions";
import { getNovelShotImageRoute } from "@workbench/lib/canvas/novel-image-route";
import { hasNovelMediaTask } from "@workbench/lib/canvas/novel-images";
import { hasNovelShotPrompt, novelShotImagePrompt, novelShotVideoPrompt } from "@workbench/lib/canvas/novel-shot-prompts";
import { novelChapterCharacters } from "@workbench/lib/canvas/novel-series";
import { novelSeriesShot, novelSeriesShotPrompt } from "@workbench/lib/canvas/novel-series-media";
import { useNovelProgress } from "@workbench/lib/canvas/novel-pipeline";
import { modelOptionName, useConfigStore } from "@workbench/stores/use-config-store";
import { openMuseVideoTask } from "../../../../../../chongwu/ui/video-api";
import { NovelShotMuseDialog } from "./novel-shot-muse";
import { formatShotDialogue, productionField } from "./novel-production-dialogs";

const field = "w-full min-w-0 select-text rounded-md border border-border bg-background px-2.5 py-1.5 text-sm text-foreground";
const shotFields = [
    ["sceneId", "场次"], ["scale", "景别"], ["angle", "机位 / 角度"], ["movement", "运镜"],
    ["visual", "画面内容"], ["narration", "旁白"], ["sound", "声音"], ["transition", "转场"], ["continuity", "连续性"],
] as const;
type Production = NonNullable<CanvasNovelShot["production"]>;

function ShotProduction({ production, onChange }: {
    production: ReadonlySnapshot<Production>;
    onChange?: (patch: Production) => void;
}) {
    const update = (patch: Partial<Production>) => onChange?.({ ...production, characters: production.characters && [...production.characters],
        propIds: production.propIds && [...production.propIds], dialogue: production.dialogue.map(line => ({ ...line })), ...patch });
    return <details className="rounded-md border border-border p-2.5" open={onChange ? true : undefined}>
        <summary className="cursor-pointer text-xs font-semibold">拍摄信息
            {!onChange && <span className="ml-2 font-normal text-muted-foreground">{[production.scale, production.movement].filter(Boolean).join(" · ")}</span>}
        </summary>
        {onChange ? <div className="mt-2 grid grid-cols-2 gap-2">
            {shotFields.map(([key, title], index) => <label className={`grid gap-1 text-xs ${index < 4 ? "" : "col-span-2"}`} key={key}>
                {title}
                {index < 4 ? <input className={productionField} value={production[key]} onChange={event => update({ [key]: event.target.value })} />
                    : <textarea className={productionField} rows={2} value={production[key]} onChange={event => update({ [key]: event.target.value })} />}
            </label>)}
            <div className="col-span-2 grid gap-2">
                <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium">台词</span>
                    <Button type="button" size="sm" variant="ghost" onClick={() => update({ dialogue: [...production.dialogue, { speaker: "", text: "" }] })}>
                        <Plus />添加台词
                    </Button>
                </div>
                {production.dialogue.map((line, index) => <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] gap-1.5" key={index}>
                    <input aria-label={`台词 ${index + 1} 说话人`} placeholder="说话人" className={productionField} value={line.speaker}
                        onChange={event => update({ dialogue: production.dialogue.map((value, current) => index === current ? { ...value, speaker: event.target.value } : value) })} />
                    <input aria-label={`台词 ${index + 1} 表演提示`} placeholder="表演提示" className={productionField} value={line.delivery ?? ""}
                        onChange={event => update({ dialogue: production.dialogue.map((value, current) => index === current ? { ...value, delivery: event.target.value } : value) })} />
                    <Button aria-label={`删除台词 ${index + 1}`} size="icon-sm" variant="ghost" type="button"
                        onClick={() => update({ dialogue: production.dialogue.filter((_, current) => index !== current) })}><Trash2 /></Button>
                    <textarea aria-label={`台词 ${index + 1} 正文`} className={`${productionField} col-span-3`} rows={2} value={line.text}
                        onChange={event => update({ dialogue: production.dialogue.map((value, current) => index === current ? { ...value, text: event.target.value } : value) })} />
                </div>)}
            </div>
        </div> : <dl className="mt-2 grid gap-1.5 text-xs">
            {[
                ...shotFields.map(([key, title]) => ({ title, text: production[key] })),
                { title: "台词", text: formatShotDialogue(production.dialogue) },
            ].map(({ title, text }) => <div className="grid grid-cols-[5rem_minmax(0,1fr)] gap-2" key={title}>
                <dt className="text-muted-foreground">{title}</dt><dd className="whitespace-pre-wrap break-words">{text || "—"}</dd>
            </div>)}
        </dl>}
    </details>;
}

export function NovelShotContent({ ctx }: CanvasNodeContentProps) {
    const graph = useSyncExternalStore(ctx.subscribe, ctx.getSnapshot);
    const progress = useNovelProgress(state => state.runs[graph.projectId]);
    const nodeId = ctx.node.id;
    const current = progress?.stageId === nodeId ? progress : undefined;
    const config = useConfigStore(state => state.config);
    const openConfigDialog = useConfigStore(state => state.openConfigDialog);
    const imagePickerId = useId();
    const [imageModelDraft, setImageModelDraft] = useState<string | null>(null);
    const [roleDraft, setRoleDraft] = useState<string[] | null>(null);
    const [designDraft, setDesignDraft] = useState<{ locationId: string | null; propIds: string[] } | null>(null);
    const [draft, setDraft] = useState<Partial<CanvasNovelShot> | null>(null);
    const [working, setWorking] = useState(false);
    const [museOpen, setMuseOpen] = useState(false);
    const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
    const requestedVideo = useRef(false);
    const titleInput = useRef<HTMLInputElement>(null);
    const editButton = useRef<HTMLButtonElement>(null);
    const wasEditing = useRef(false);
    const editing = draft !== null;
    useEffect(() => {
        if (working || editing === wasEditing.current) return;
        wasEditing.current = editing;
        if (editing) titleInput.current?.focus();
        else editButton.current?.focus({ preventScroll: true });
    }, [editing, working]);
    useEffect(() => {
        if (!requestedVideo.current || !current || current.active) return;
        requestedVideo.current = false;
        if (current.museHandoff) setMuseOpen(true);
    }, [current]);
    const binding = ctx.node.metadata?.novelShotCard;
    if (!binding) return <p className="p-4 text-sm text-muted-foreground">请从分镜脚本生成镜头节点。</p>;

    const ids = new Set(graph.connections.filter(edge => edge.fromNodeId === nodeId).map(edge => edge.toNodeId));
    const outputs = graph.nodes.filter(node => ids.has(node.id) && node.metadata?.novelOrigin?.stageId === nodeId);
    const imagePrompt = novelShotImagePrompt(binding.shot);
    const imageOutputs = outputs.filter(node => {
        const origin = node.metadata?.novelOrigin;
        return node.type === CanvasNodeType.Image && origin && novelShotImagePrompt(origin.shot) === imagePrompt;
    });
    const image = imageOutputs.findLast(node => getNodeMediaResource(node, undefined, ctx.scope, "render")?.kind === "image") ?? imageOutputs.at(-1);
    const inputIds = new Set(graph.connections.filter(edge => edge.toNodeId === nodeId).map(edge => edge.fromNodeId));
    const seriesShot = novelSeriesShot(graph, ctx.node, ctx.scope, "render");
    const series = seriesShot?.context ? seriesShot : undefined;
    const people = series?.references ?? graph.nodes.filter(node => node.type === CanvasNodeType.Image && node.id !== image?.id && inputIds.has(node.id) &&
        getNodeMediaResource(node, undefined, ctx.scope, "render")?.kind === "image");
    const storyboard = graph.nodes.find(node => node.id === binding.storyboardId);
    const legacyImage = graph.nodes.find(node => node.type === NOVEL_NODE_TYPES.images &&
        graph.connections.some(edge => edge.fromNodeId === binding.storyboardId && edge.toNodeId === node.id));
    const imageRoute = getNovelShotImageRoute(config, series
        ? { novelImageModel: series.context.settings.imageModel, novelImageProvider: "channel" }
        : ctx.node.metadata, storyboard?.metadata, legacyImage?.metadata, !!people.length);
    const draftImageRoute = imageModelDraft === null ? undefined : getNovelShotImageRoute(config,
        { novelImageModel: imageModelDraft, novelImageProvider: "channel" }, storyboard?.metadata, legacyImage?.metadata, !!people.length);
    const frame = image && getNodeMediaResource(image, undefined, ctx.scope, "render");
    const referenceOnly = import.meta.env.VITE_CHONGWU_LOCAL === "1" && !frame && people.length > 0;
    const hasSeriesDesign = Boolean(series?.location || series?.props.length);
    const videoPrompt = novelShotVideoPrompt(binding.shot, referenceOnly && !series ? people : [], false, referenceOnly, hasSeriesDesign);
    const composerVideoPrompt = referenceOnly ? novelShotVideoPrompt(binding.shot, series ? [] : people, true, true, hasSeriesDesign) : undefined;
    const videos = outputs.filter(node => node.type === CanvasNodeType.Video);
    const matchingVideo = videos.findLast(node => {
        const origin = node.metadata?.novelOrigin;
        if (referenceOnly) return node.metadata?.videoMode === "reference" && node.metadata.composerContent === composerVideoPrompt;
        return origin && novelShotImagePrompt(origin.shot) === imagePrompt &&
            node.metadata?.videoMode !== "reference" &&
            novelShotVideoPrompt(origin.shot) === videoPrompt && origin.shot.seconds === binding.shot.seconds;
    });
    const video = matchingVideo ?? videos.findLast(node => getNodeMediaResource(node, undefined, ctx.scope, "render")?.kind === "video");
    const museTask = video?.metadata?.webVideoTask;
    const videoReady = video && getNodeMediaResource(video, undefined, ctx.scope, "render")?.kind === "video";
    const imagePending = imageOutputs.some(hasNovelMediaTask);
    const videoPending = videos.some(hasNovelMediaTask);
    const busy = working || !!progress?.active;
    const locked = busy || imagePending || videoPending;
    const shown = { ...binding.shot, ...draft };
    const feedbackMessage = feedback?.text || current?.message;
    const feedbackError = feedback?.text ? feedback.error : current?.error;
    const imageMessage = frame ? "已有首帧" : imagePending ? "正在生成首帧" : referenceOnly ? "人物参考生视频 · Muse"
        : image?.metadata?.status === "error" ? "首帧生成失败" : "待生成首帧";
    const videoMessage = videoReady ? (video === matchingVideo ? "已出片" : "已有成片")
        : video?.metadata?.webVideoTask ? "已有任务，可查看原任务"
        : videoPending ? "等待视频结果"
        : video?.metadata?.status === "error" ? "视频生成失败" : "尚未生成视频";

    async function perform(action: () => Promise<unknown>) {
        setWorking(true);
        setFeedback(undefined);
        try {
            await action();
        } catch (cause) {
            if (!ctx.scope.signal.aborted) {
                const error = cause instanceof PluginError && cause.cause instanceof Error ? cause.cause : cause;
                setFeedback({ text: error instanceof Error ? error.message : "本次操作未完成。", error: true });
            }
        } finally {
            setWorking(false);
        }
    }

    async function copy(text: string, label: string) {
        try {
            await navigator.clipboard.writeText(text);
            setFeedback({ text: `已复制${label}。` });
        } catch {
            setFeedback({ text: "剪贴板暂不可用，可选中提示词后手动复制。", error: true });
        }
    }

    function run(kind: "image" | "video") {
        if (kind === "image" && imageRoute.issue && !seriesShot) {
            setImageModelDraft(imageRoute.model);
            return;
        }
        requestedVideo.current = kind === "video";
        void perform(async () => {
            try {
                await hostActions.nodeRunNovelShot({ nodeId, kind }, ctx.scope.signal);
            } catch (error) {
                requestedVideo.current = false;
                throw error;
            }
        });
    }

    async function saveRoles(roles?: string[]) {
        await perform(async () => {
            await ctx.updateMetadata({ novelCastOverrides: roles });
            await ctx.plugin.canvas().flush();
            setRoleDraft(null);
        });
    }

    async function saveDesigns(designs?: NonNullable<typeof designDraft>) {
        await perform(async () => {
            await hostActions.nodeSetNovelShotDesigns({ nodeId, designs }, ctx.scope.signal);
            setDesignDraft(null);
        });
    }

    async function saveImageModel() {
        if (!imageModelDraft || draftImageRoute?.issue) return;
        await perform(async () => {
            await ctx.updateMetadata({ novelImageModel: imageModelDraft, novelImageProvider: "channel" });
            await ctx.plugin.canvas().flush();
            setImageModelDraft(null);
            setFeedback({ text: "分镜图模型已保存，可重新点击生成。" });
        });
    }

    function importVideo() {
        setMuseOpen(false);
        void perform(async () => {
            const { videoNodeId } = await hostActions.nodePrepareNovelShotVideo({ nodeId }, ctx.scope.signal);
            await hostActions.canvasOpenMediaPicker({ nodeId: videoNodeId, videoOnly: true }, ctx.scope.signal);
        });
    }

    const label = `镜头 ${String(binding.index + 1).padStart(2, "0")}`;
    return <article data-novel-shot data-novel-shot-index={binding.index} data-canvas-editor data-canvas-no-zoom data-canvas-shortcuts-ignore
        className="flex size-full min-h-0 flex-col overflow-hidden rounded-[inherit] bg-card text-card-foreground"
        onMouseDown={event => {
            if (event.target instanceof Element && event.target.closest("button,input,select,textarea,label,summary")) event.stopPropagation();
        }} onKeyDown={event => {
            if (event.key === "Escape" && editing && !working) {
                event.stopPropagation();
                setDraft(null);
            }
        }}>
        <header className="flex min-h-14 shrink-0 cursor-move items-center gap-2.5 border-b border-border px-3.5 py-2.5">
            <Clapperboard aria-hidden="true" className="size-5 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
                <p className="text-[11px] font-medium leading-tight text-muted-foreground">{label}</p>
                <h3 className="truncate text-[15px] font-semibold leading-snug" title={binding.shot.title}>{binding.shot.title}</h3>
            </div>
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{binding.shot.seconds} 秒</span>
            {!draft && <Button ref={editButton} type="button" variant="ghost" size="icon-sm" disabled={locked} aria-label="编辑镜头" title="编辑镜头"
                onClick={() => { setFeedback(undefined); setDraft({}); }}><Pencil /></Button>}
        </header>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3.5 py-3 thin-scrollbar">
            {shown.production && <ShotProduction production={shown.production}
                onChange={draft && !locked ? production => setDraft({ ...draft, production }) : undefined} />}
            <div className="flex items-center gap-3">
                {frame?.kind === "image" && image ? <button type="button" aria-label="查看首帧原图" title="查看首帧原图"
                    className="shrink-0 overflow-hidden rounded-lg border border-border bg-muted focus-visible:outline-2 focus-visible:outline-ring"
                    onClick={() => void perform(() => ctx.commands.execute(nodePreviewImage, { nodeId: image.id }, { scope: ctx.scope }))}>
                    <ImageThumbnail storageKey={frame.storageKey} alt="首帧" className="h-[60px] w-[100px]" />
                </button> : <div className="grid h-[60px] w-[100px] shrink-0 place-items-center rounded-lg border border-dashed border-border text-muted-foreground">
                    <ImageIcon aria-hidden="true" className="size-5" />
                </div>}
                <div className="min-w-0 space-y-1">
                    <p className="text-sm font-medium">{imageMessage}</p>
                    <div className="flex flex-wrap items-center gap-1">
                        <Button type="button" variant="ghost" size="sm" className="h-7 px-1.5" disabled={locked || !!draft} onClick={() => void perform(async () => {
                            const { imageNodeId } = await hostActions.nodePrepareNovelShotImage({ nodeId }, ctx.scope.signal);
                            await hostActions.canvasOpenMediaPicker({ nodeId: imageNodeId }, ctx.scope.signal);
                        })}><Upload />{frame ? "替换首帧" : "上传首帧"}</Button>
                        {image && !frame && <Button type="button" variant="ghost" size="sm" className="h-7 px-1.5"
                            onClick={() => void perform(() => ctx.commands.execute(canvasFocusNode, { nodeId: image.id }, { scope: ctx.scope }))}>查看图片节点</Button>}
                        {video && videoReady && !frame && <Button type="button" variant="ghost" size="sm" className="h-7 px-1.5"
                            disabled={locked || editing} onClick={() => void perform(async () => {
                                await hostActions.nodeUseNovelVideoFirstFrame({ nodeId, videoNodeId: video.id }, ctx.scope.signal);
                                setFeedback({ text: "已从本镜成片提取首帧并写入图片节点。" });
                            })}>从成片提取首帧</Button>}
                    </div>
                </div>
            </div>

            {series && <section className="space-y-1 rounded-md border border-border p-2.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-1">
                    <Button type="button" variant="ghost" size="sm" className="h-7 px-1.5"
                        onClick={() => void perform(() => ctx.commands.execute(canvasFocusNode, { nodeId: series.context.series.id }, { scope: ctx.scope }))}>
                        {series.context.series.title}
                    </Button>
                    <Button type="button" variant="ghost" size="sm" className="h-7 px-1.5" disabled={locked || editing}
                        onClick={() => setRoleDraft(series.roles.map(role => role.node.id))}>指定本镜角色</Button>
                </div>
                <p className="text-muted-foreground">首帧 {modelOptionName(imageRoute.model) || "待选模型"} · {series.context.settings.aspectRatio} · {series.size.replace("x", " × ")}</p>
                <p>出场角色 · {series.roles.map(role => role.profile.name).join("、") || (series.declared ? "无" : "待确认")}</p>
                {series.roles.map(role => <Button key={role.node.id} type="button" variant="ghost" size="sm" className="h-7 w-full justify-start px-1.5"
                    onClick={() => void perform(() => ctx.commands.execute(canvasFocusNode, { nodeId: role.node.id }, { scope: ctx.scope }))}>
                    <span className="truncate">{role.profile.name}</span><span className="text-muted-foreground">定装图 {role.images.length} 张</span>
                </Button>)}
                <div className="border-t border-border pt-1.5">
                    <div className="flex items-center justify-between gap-1">
                        <span className="font-medium">场景与道具</span>
                        <Button type="button" variant="ghost" size="sm" className="h-7 px-1.5" disabled={locked || editing}
                            onClick={() => setDesignDraft({ locationId: series.location?.node.id ?? null, propIds: series.props.map(prop => prop.node.id) })}>选择场景与道具</Button>
                    </div>
                    {!series.location && <p className="text-muted-foreground">场景 · {series.designs.declaredLocation ? "无" : "未指定"}</p>}
                    {series.location && <Button type="button" variant="ghost" size="sm" className="h-7 w-full justify-start px-1.5"
                        onClick={() => void perform(() => ctx.commands.execute(canvasFocusNode, { nodeId: series.location!.node.id }, { scope: ctx.scope }))}>
                        <MapPin /><span className="truncate">{series.location.profile.name}</span><span className="text-muted-foreground">场景</span>
                    </Button>}
                    {series.props.map(prop => <Button key={prop.node.id} type="button" variant="ghost" size="sm" className="h-7 w-full justify-start px-1.5"
                        onClick={() => void perform(() => ctx.commands.execute(canvasFocusNode, { nodeId: prop.node.id }, { scope: ctx.scope }))}>
                        <Package /><span className="truncate">{prop.profile.name}</span><span className="text-muted-foreground">道具</span>
                    </Button>)}
                    {!series.props.length && <p className="text-muted-foreground">道具 · {series.designs.declaredProps ? "无" : "未指定"}</p>}
                </div>
            </section>}
            {seriesShot?.issue && <p className="text-xs text-destructive">{seriesShot.issue}</p>}
            <div className="flex flex-wrap items-center justify-between gap-1 text-xs">
                <span>
                    <span className="font-medium">{series ? "本镜参考图" : "人物参考"}</span> <span className="text-muted-foreground">{people.length} 张</span>
                </span>
                {!seriesShot && <Button type="button" variant="ghost" size="sm" className="h-7 px-1.5" disabled={locked || editing}
                    onClick={() => void perform(() => hostActions.canvasOpenMediaPicker({ referenceTargetId: nodeId, imageOnly: true }, ctx.scope.signal))}>
                    <Upload />上传人物参考
                </Button>}
            </div>
            {people.length > 0 && <ul aria-label={series ? "本镜头的系列参考图" : "本镜头的人物参考"} className="space-y-1">
                {people.map(person => <li key={person.id}>
                    <Button type="button" variant="ghost" size="sm" title={person.title} className="h-7 w-full justify-start px-1.5"
                        onClick={() => void perform(() => ctx.commands.execute(nodePreviewImage, { nodeId: person.id }, { scope: ctx.scope }))}>
                        <ImageIcon /><span className="truncate">{person.title}</span>
                    </Button>
                </li>)}
            </ul>}

            {draft && <div className="grid grid-cols-[minmax(0,1fr)_6rem] gap-2">
                <label className="grid gap-1 text-xs">镜头名称
                    <input ref={titleInput} className={field} value={shown.title} maxLength={80} disabled={locked}
                        onChange={event => setDraft({ ...draft, title: event.target.value })} />
                </label>
                <label className="grid gap-1 text-xs">片段时长
                    <select aria-label="片段时长" className={field} value={shown.seconds} disabled={locked}
                        onChange={event => setDraft({ ...draft, seconds: Number(event.target.value) })}>
                        {Array.from({ length: 7 }, (_, index) => <option key={index + 4} value={index + 4}>{index + 4} 秒</option>)}
                    </select>
                </label>
            </div>}

            {([
                ["imagePrompt", "图片提示词", 1600, series ? novelSeriesShotPrompt(imagePrompt, series, "image") : imagePrompt],
                ["videoPrompt", "视频提示词", 2200, series ? novelSeriesShotPrompt(videoPrompt, series, "video", frame ? image?.id : undefined) : videoPrompt],
            ] as const).map(([key, name, limit, effective]) => <div key={key} className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium">{draft && shown.production ? `${name}补充` : name}</span>
                    <Button type="button" variant="ghost" size="icon-sm" className="size-7" aria-label={`复制${name}`} title={`复制${name}`}
                        disabled={!(draft ? shown[key] : effective).trim()} onClick={() => void copy(draft ? shown[key] : effective, name)}><Copy /></Button>
                </div>
                <textarea aria-label={name} className={`${field} block resize-none read-only:bg-muted/35`} rows={3} value={draft ? shown[key] : effective}
                    readOnly={!draft || locked} maxLength={draft ? limit : undefined} placeholder="尚未填写"
                    onChange={event => { if (draft) setDraft({ ...draft, [key]: event.target.value }); }} />
            </div>)}
            <div className="flex items-center justify-between gap-1 text-xs text-muted-foreground">
                <span className="flex items-center gap-1.5"><Video aria-hidden="true" className="size-3.5" />{videoMessage}</span>
                {video && <Button type="button" variant="ghost" size="sm" className="h-7 px-1.5"
                    onClick={() => void perform(() => ctx.commands.execute(canvasFocusNode, { nodeId: video.id }, { scope: ctx.scope }))}>查看视频节点</Button>}
            </div>
            {!editing && !seriesShot && <div className="text-xs">
                <Button type="button" variant="ghost" size="sm" className="h-7 px-1.5" disabled={locked} onClick={() => setImageModelDraft(imageRoute.model)}>
                    分镜图模型
                </Button>
                {imageRoute.issue && <p className="mt-1 break-words text-muted-foreground">{imageRoute.issue}</p>}
            </div>}
            {!editing && series && imageRoute.issue && <p className="text-xs text-destructive">{imageRoute.issue}</p>}
            {museTask?.model === "cw-muse-native::muse-video" && <Button type="button" variant="link" size="sm" className="h-auto p-0"
                disabled={working} onClick={() => void perform(() => openMuseVideoTask(museTask.id))}>打开 Muse 原对话</Button>}
            {feedbackMessage && <p role={feedbackError ? "alert" : "status"} className={`break-words text-xs ${feedbackError ? "text-destructive" : "text-muted-foreground"}`}>{feedbackMessage}</p>}
            {current?.museHandoff && frame?.kind === "image" && <Button type="button" variant="link" size="sm" className="h-auto p-0"
                disabled={locked || editing} onClick={() => setMuseOpen(true)}>在 Muse 网页生成</Button>}
        </div>

        <footer className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border px-3.5 py-2.5">
            {draft ? <>
                <Button type="button" size="sm" disabled={locked || !shown.title.trim() || !Object.keys(draft).length}
                    onClick={() => void perform(async () => {
                        await hostActions.nodeEditNovelShot({ nodeId, patch: draft }, ctx.scope.signal);
                        setDraft(null);
                        setFeedback({ text: "镜头已保存。" });
                    })}>保存修改</Button>
                <Button type="button" variant="ghost" size="sm" disabled={working} onClick={() => setDraft(null)}>取消</Button>
            </> : <>
                <Button type="button" variant="outline" size="sm" disabled={locked || !hasNovelShotPrompt(binding.shot, "image")} onClick={() => run("image")}><ImageIcon />生成分镜图</Button>
                <Button type="button" size="sm" disabled={locked || (!frame && !referenceOnly) || !hasNovelShotPrompt(binding.shot, "video")} onClick={() => run("video")}><Video />生成视频</Button>
                <Button type="button" variant="outline" size="sm" disabled={locked || (!frame && !referenceOnly)} onClick={importVideo}><Upload />导入成片</Button>
            </>}
        </footer>
        {draftImageRoute && <CanvasDialog title="分镜图模型" open width={450} onClose={() => { if (!working) setImageModelDraft(null); }}>
            <div className="space-y-3">
                <label htmlFor={imagePickerId} className="block text-sm">为本镜头选择图片模型</label>
                <ModelPicker id={imagePickerId} config={config} capability="image" value={imageModelDraft ?? ""} fullWidth
                    placeholder="选择分镜图模型" onChange={setImageModelDraft} />
                {draftImageRoute.issue && <p role="status" className="break-words text-xs text-muted-foreground">{draftImageRoute.issue}</p>}
                {feedback?.error && <p role="alert" className="break-words text-xs text-destructive">{feedback.text}</p>}
                <div className="flex flex-wrap justify-end gap-2">
                    <Button type="button" variant="ghost" disabled={working} onClick={() => {
                        setImageModelDraft(null);
                        openConfigDialog();
                    }}>渠道设置</Button>
                    <Button type="button" disabled={working || !imageModelDraft || !!draftImageRoute.issue} onClick={() => void saveImageModel()}>保存模型</Button>
                </div>
            </div>
        </CanvasDialog>}
        {series && roleDraft && <CanvasDialog title="指定本镜角色" open width={420} onClose={() => setRoleDraft(null)}>
            <div className="space-y-3 text-sm">
                {novelChapterCharacters(series.context).map(role => <label key={role.node.id} className="flex cursor-pointer items-center gap-2">
                    <input type="checkbox" checked={roleDraft.includes(role.node.id)} onChange={event => setRoleDraft(event.target.checked
                        ? [...roleDraft, role.node.id] : roleDraft.filter(id => id !== role.node.id))} />
                    {role.profile.name}
                </label>)}
                {!roleDraft.length && <p className="text-muted-foreground">保存空名单会将本镜设为无出场角色。</p>}
                <div className="flex flex-wrap justify-end gap-2">
                    {ctx.node.metadata?.novelCastOverrides && <Button type="button" variant="ghost" disabled={working} onClick={() => void saveRoles()}>恢复分镜角色</Button>}
                    <Button type="button" disabled={working || !series.context.chapterCast} onClick={() => void saveRoles(roleDraft)}>保存本镜角色</Button>
                </div>
            </div>
        </CanvasDialog>}
        {series && designDraft && <CanvasDialog title="选择本镜场景与道具" open width={445} onClose={() => setDesignDraft(null)}>
            <div className="space-y-3 text-sm">
                <label className="grid gap-1">本镜场景
                    <select className={field} value={designDraft.locationId ?? ""} disabled={working}
                        onChange={event => setDesignDraft({ ...designDraft, locationId: event.target.value || null })}>
                        <option value="">无场景引用</option>
                        {series.context.locations.map(location => <option key={location.node.id} value={location.node.id}>{location.profile.name}</option>)}
                    </select>
                </label>
                <fieldset disabled={working} className="space-y-1 rounded-md border border-border p-2.5">
                    <legend className="px-1">本镜道具</legend>
                    {series.context.props.map(prop => <label key={prop.node.id} className="flex cursor-pointer items-center gap-2">
                        <input type="checkbox" checked={designDraft.propIds.includes(prop.node.id)}
                            onChange={event => setDesignDraft({ ...designDraft, propIds: event.target.checked
                                ? [...designDraft.propIds, prop.node.id] : designDraft.propIds.filter(id => id !== prop.node.id) })} />
                        {prop.profile.name}
                    </label>)}
                    {!series.context.props.length && <p className="text-muted-foreground">可在系列设定中添加道具。</p>}
                </fieldset>
                <div className="flex flex-wrap justify-end gap-2">
                    {ctx.node.metadata?.novelDesignOverrides && <Button type="button" variant="ghost" disabled={working}
                        onClick={() => void saveDesigns()}>恢复分镜引用</Button>}
                    <Button type="button" disabled={working} onClick={() => void saveDesigns(designDraft)}>保存本镜引用</Button>
                </div>
            </div>
        </CanvasDialog>}
        {current?.museHandoff && frame?.kind === "image" && <NovelShotMuseDialog shot={{ ...binding.shot, videoPrompt }} frame={frame}
            message={current.message} open={museOpen} onOpenChange={setMuseOpen} onImport={importVideo} signal={ctx.scope.signal} />}
    </article>;
}
