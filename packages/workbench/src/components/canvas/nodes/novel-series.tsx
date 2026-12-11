import { useId, useState, useSyncExternalStore, type ReactNode } from "react";
import { BookOpen, ImageIcon, Link2, MapPin, Package, Plus, Upload, UserRound } from "lucide-react";
import { nanoid } from "nanoid";
import type { CanvasNodeContentProps, CanvasNodeContext, ReadonlyCanvasNode, ReadonlySnapshot } from "@infinite-canvas/plugin-sdk";
import { canvasFocusNode, nodePreviewImage } from "@infinite-canvas/plugin-sdk/builtin";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { CanvasNodeType, NOVEL_NODE_TYPES, type CanvasNovelCharacter, type CanvasNovelDesign, type CanvasNovelSeries } from "@infinite-canvas/shared/canvas/schema/canvas";
import type { CanvasDocumentOp } from "@infinite-canvas/shared/canvas/ops/apply";
import { PluginError } from "@infinite-canvas/shared/plugins";
import { ImageThumbnail } from "@workbench/components/image-thumbnail";
import { ModelPicker } from "@workbench/components/model-picker";
import { createCanvasNode } from "@workbench/lib/canvas/canvas-node-factory";
import { getNodeMediaResource } from "@workbench/lib/canvas/canvas-resource-references";
import { hostActions } from "@workbench/lib/canvas/host-actions";
import { positionNovelChild, positionNovelParent } from "@workbench/lib/canvas/novel-graph";
import { getNovelShotImageRoute } from "@workbench/lib/canvas/novel-image-route";
import { defaultNovelSeries, novelSeriesImageSize, resolveNovelSeries } from "@workbench/lib/canvas/novel-series";
import { useNovelProgress } from "@workbench/lib/canvas/novel-pipeline";
import { mediaRatioOptions } from "@workbench/lib/media-size";
import { hasNodeMedia } from "@workbench/lib/media-source";
import { modelOptionLabel, useConfigStore } from "@workbench/stores/use-config-store";

const field = "w-full min-w-0 select-text rounded-md border border-border bg-background px-2.5 py-1.5 text-sm text-foreground";
const emptyCharacter: CanvasNovelCharacter = { name: "", aliases: [], identity: "", wardrobe: "" };
const emptyDesign: CanvasNovelDesign = { name: "", aliases: [], description: "", continuity: "" };
const designChoices = {
    location: {
        noun: "场景", title: "场景设定", Icon: MapPin,
        descriptionHint: "空间布局、建筑风格、陈设材质和关键地标",
        continuityHint: "需要跨镜保留的位置关系，以及允许随时间改变的光线或天气",
        imageHint: "选用能看清空间布局和关键地标的设计图。",
    },
    prop: {
        noun: "道具", title: "道具设定", Icon: Package,
        descriptionHint: "材质、尺寸、形状、颜色和识别标记",
        continuityHint: "需要跨镜保留的外观，以及可随剧情改变的状态和使用方式",
        imageHint: "选用能看清材质、形状和识别标记的设计图。",
    },
} as const;

type DesignKind = keyof typeof designChoices;

function parseAliases(value: string, name: string) {
    return [...new Set(value.split(/[、,，;；\n]/).map(alias => alias.trim()).filter(alias => alias && alias !== name))];
}

function stopEditorInteraction(event: { target: EventTarget; stopPropagation(): void }) {
    if (event.target instanceof Element && event.target.closest("button,input,select,textarea,label,details")) event.stopPropagation();
}

function useContinuityActions(ctx: CanvasNodeContext) {
    const [working, setWorking] = useState(false);
    const [error, setError] = useState("");
    async function perform(action: () => Promise<unknown>) {
        setWorking(true);
        setError("");
        try {
            await action();
        } catch (cause) {
            if (ctx.scope.signal.aborted) return;
            const issue = cause instanceof PluginError && cause.cause instanceof Error ? cause.cause : cause;
            setError(issue instanceof Error ? issue.message : "画布暂时无法完成这项操作。");
        } finally {
            setWorking(false);
        }
    }
    const focus = (nodeId: string) => ctx.commands.execute(canvasFocusNode, { nodeId }, { scope: ctx.scope });
    const save = async (ops: CanvasDocumentOp[]) => {
        await ctx.transact(ops);
        await ctx.plugin.canvas().flush();
    };
    return { working, error, perform, focus, save };
}

function connect(fromNodeId: string, toNodeId: string): CanvasDocumentOp {
    return { type: "connect_nodes", connection: { id: nanoid(), fromNodeId, toNodeId } };
}

function addCharacter(ctx: CanvasNodeContext, series: ReadonlyCanvasNode, profile: CanvasNovelCharacter, placed = ctx.getNodes()) {
    const node = createCanvasNode(NOVEL_NODE_TYPES.character, series.position, { novelCharacter: profile });
    node.title = profile.name ? `角色 · ${profile.name}` : "人物定装";
    return positionNovelParent(node, series, placed);
}

function LinkPicker({ label, action, nodes, disabled, onLink }: {
    label: string;
    action: string;
    nodes: readonly ReadonlyCanvasNode[];
    disabled?: boolean;
    onLink: (nodeId: string) => void;
}) {
    const [chosen, setChosen] = useState("");
    if (!nodes.length) return null;
    const selected = nodes.some(node => node.id === chosen) ? chosen : "";
    return <div className="flex items-end gap-1.5">
        <label className="grid min-w-0 flex-1 gap-1 text-xs">
            {label}
            <select className={field} disabled={disabled} value={selected} onChange={event => setChosen(event.target.value)}>
                <option value="">请选择</option>
                {nodes.map(node => <option key={node.id} value={node.id}>{node.title}</option>)}
            </select>
        </label>
        <Button type="button" variant="ghost" size="sm" disabled={disabled || !selected} onClick={() => onLink(selected)}>
            <Link2 />{action}
        </Button>
    </div>;
}

function ContinuityCard({ title, children, error, kind }: { title: string; children: ReactNode; error: string; kind: "series" | "character" | DesignKind }) {
    return <article data-novel-series-node={kind} data-canvas-editor data-canvas-no-zoom data-canvas-shortcuts-ignore
        className="nodrag flex h-full w-full min-h-0 flex-col gap-3 overflow-auto rounded-[inherit] bg-card p-4 text-card-foreground"
        onPointerDown={stopEditorInteraction} onMouseDown={stopEditorInteraction}>
        <h3 className="font-semibold">{title}</h3>
        {children}
        {error && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
    </article>;
}

export function NovelSeriesContent({ ctx }: CanvasNodeContentProps) {
    const graph = useSyncExternalStore(ctx.subscribe, ctx.getSnapshot);
    const config = useConfigStore(state => state.config);
    const activeRun = useNovelProgress(state => !!state.runs[graph.projectId]?.active);
    const { working, error, perform, focus, save } = useContinuityActions(ctx);
    const modelLabel = useId();
    const [draft, setDraft] = useState<CanvasNovelSeries>();
    const [titleDraft, setTitleDraft] = useState<string>();
    const settings = draft ?? ctx.node.metadata?.novelSeries ?? defaultNovelSeries;
    const title = titleDraft ?? ctx.node.title;
    const nodeId = ctx.node.id;
    const scope = resolveNovelSeries(graph, nodeId);
    const directIds = new Set(graph.connections.filter(edge => edge.fromNodeId === nodeId).map(edge => edge.toNodeId));
    const chapters = graph.nodes.filter(node => directIds.has(node.id) && (node.type === NOVEL_NODE_TYPES.source || node.type === NOVEL_NODE_TYPES.storyboard));
    const unusedChapters = graph.nodes.filter(node => (node.type === NOVEL_NODE_TYPES.source || node.type === NOVEL_NODE_TYPES.storyboard) &&
        !resolveNovelSeries(graph, node.id));
    const linkedAssets = new Set(graph.connections.filter(edge => edge.toNodeId === nodeId).map(edge => edge.fromNodeId));
    const castNodes = graph.nodes.filter(node => node.type === NOVEL_NODE_TYPES.character);
    const characters = castNodes.filter(node => linkedAssets.has(node.id));
    const availableCharacters = castNodes.filter(node => !linkedAssets.has(node.id));
    const disabled = working || activeRun;
    const size = novelSeriesImageSize(settings).replace("x", " × ");
    const route = settings.imageModel && getNovelShotImageRoute(config, { novelImageModel: settings.imageModel }, undefined, undefined, true);

    async function saveSettings() {
        await save([{ type: "update_node", id: nodeId, patch: { title: title.trim() || "系列设定" },
            metadata: { novelSeries: { ...settings, style: settings.style.trim() } } }]);
        setDraft(undefined);
        setTitleDraft(undefined);
    }

    return <ContinuityCard title="系列设定" error={error} kind="series">
        <fieldset disabled={disabled} className="grid gap-2">
            <label className="grid gap-1 text-xs">系列名称
                <input className={field} maxLength={80} value={title} onChange={event => setTitleDraft(event.target.value)} />
            </label>
            <label className="grid gap-1 text-xs">全系列视觉风格
                <textarea className={field} rows={2} value={settings.style}
                    placeholder="时代、摄影或绘画风格、色彩与光线基调"
                    onChange={event => setDraft({ ...settings, style: event.target.value })} />
            </label>
            <label className="text-xs" htmlFor={modelLabel}>统一首帧模型</label>
            <ModelPicker id={modelLabel} config={config} capability="image" fullWidth value={settings.imageModel}
                onChange={imageModel => setDraft({ ...settings, imageModel })} />
            {route && route.issue && <p role="status" className="text-xs text-destructive">{route.issue}</p>}
            <div className="grid grid-cols-2 gap-2 text-xs">
                <label className="grid gap-1">统一画幅
                    <select className={field} value={settings.aspectRatio}
                        onChange={event => setDraft({ ...settings, aspectRatio: event.target.value as CanvasNovelSeries["aspectRatio"] })}>
                        {mediaRatioOptions.filter(option => option.value !== "auto").map(option =>
                            <option key={option.value} value={option.value}>{option.value}</option>)}
                    </select>
                </label>
                <label className="grid gap-1">首帧分辨率
                    <select className={field} value={settings.imageResolution}
                        onChange={event => setDraft({ ...settings, imageResolution: event.target.value as CanvasNovelSeries["imageResolution"] })}>
                        <option value="1k">1K</option><option value="2k">2K</option><option value="4k">4K</option>
                        {settings.imageResolution === "auto" && <option value="auto">自动</option>}
                    </select>
                </label>
            </div>
            <p className="text-xs text-muted-foreground">首帧输出 {size}。画幅不符时保留原构图、等比留边。</p>
            <Button type="button" size="sm" className="justify-self-start"
                disabled={!draft && titleDraft === undefined} onClick={() => void perform(saveSettings)}>保存系列设定</Button>
        </fieldset>
        <section className="space-y-1.5 border-t border-border pt-3" aria-label="系列人物定装">
            <h4 className="text-sm font-semibold">系列人物定装</h4>
            {characters.length > 0 && <ul className="space-y-1">
                {characters.map(node => {
                    const count = scope?.characters.find(character => character.node.id === node.id)?.references.filter(hasNodeMedia).length ?? 0;
                    return <li key={node.id}>
                        <Button type="button" size="sm" variant="ghost" onClick={() => void perform(() => focus(node.id))}
                            className="h-7 w-full justify-start px-1.5">
                            <UserRound /><span className="truncate">{node.metadata?.novelCharacter?.name || "未命名角色"}</span>
                            <span className="ml-auto text-xs text-muted-foreground">{count ? `${count} 张定装图` : "待添加定装图"}</span>
                        </Button>
                    </li>;
                })}
            </ul>}
            <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={() => void perform(async () => {
                const character = addCharacter(ctx, ctx.node, emptyCharacter);
                await save([{ type: "add_node", node: character }, connect(character.id, nodeId)]);
                await focus(character.id);
            })}><Plus />新建角色</Button>
            <LinkPicker label="复用画布人物定装" action="加入系列角色" nodes={availableCharacters} disabled={disabled}
                onLink={id => void perform(() => save([connect(id, nodeId)]))} />
        </section>
        {(["location", "prop"] as const).map(kind => {
            const { noun, title, Icon } = designChoices[kind];
            const all = graph.nodes.filter(node => node.type === NOVEL_NODE_TYPES[kind]);
            const linked = all.filter(node => linkedAssets.has(node.id));
            const available = all.filter(node => !linkedAssets.has(node.id));
            const designs = kind === "location" ? scope?.locations : scope?.props;
            return <details key={kind} className="rounded-md border border-border px-2.5 py-2 text-xs">
                <summary className="cursor-pointer font-medium">{title} · {linked.length}</summary>
                <div className="mt-2 space-y-1.5">
                    {linked.map(node => {
                        const count = designs?.find(design => design.node.id === node.id)?.references.filter(hasNodeMedia).length ?? 0;
                        return <Button key={node.id} type="button" size="sm" variant="ghost" className="h-7 w-full justify-start px-1.5"
                            onClick={() => void perform(() => focus(node.id))}>
                            <Icon /><span className="truncate">{node.metadata?.novelDesign?.name || `未命名${noun}`}</span>
                            <span className="ml-auto text-xs text-muted-foreground">{count ? `${count} 张参考图` : "待添加参考图"}</span>
                        </Button>;
                    })}
                    <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => void perform(async () => {
                        const design = positionNovelParent(createCanvasNode(NOVEL_NODE_TYPES[kind], ctx.node.position), ctx.node, ctx.getNodes());
                        await save([{ type: "add_node", node: design }, connect(design.id, nodeId)]);
                        await focus(design.id);
                    })}><Plus />新建{noun}</Button>
                    <LinkPicker label={`复用画布${title}`} action={`加入系列${noun}`} nodes={available} disabled={disabled}
                        onLink={id => void perform(() => save([connect(id, nodeId)]))} />
                </div>
            </details>;
        })}
        <section className="space-y-1.5 border-t border-border pt-3" aria-label="系列剧集">
            <h4 className="text-sm font-semibold">系列剧集</h4>
            {chapters.map(chapter => <Button key={chapter.id} type="button" variant="ghost" size="sm" className="h-7 max-w-full px-1.5"
                onClick={() => void perform(() => focus(chapter.id))}><BookOpen /><span className="truncate">{chapter.title}</span></Button>)}
            <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={() => void perform(async () => {
                const episode = positionNovelChild(createCanvasNode(NOVEL_NODE_TYPES.source, ctx.node.position), ctx.node, ctx.getNodes());
                await save([{ type: "add_node", node: episode }, connect(nodeId, episode.id)]);
                await focus(episode.id);
            })}><Plus />新建一集</Button>
            <LinkPicker label="既有小说或独立分镜" action="纳入系列" nodes={unusedChapters} disabled={disabled}
                onLink={id => void perform(() => save([connect(nodeId, id)]))} />
        </section>
    </ContinuityCard>;
}

function ContinuityImages({ ctx, actions, disabled, label, description }: {
    ctx: CanvasNodeContext;
    actions: Pick<ReturnType<typeof useContinuityActions>, "perform" | "save">;
    disabled: boolean;
    label: string;
    description: string;
}) {
    const graph = useSyncExternalStore(ctx.subscribe, ctx.getSnapshot);
    const { perform, save } = actions;
    const nodeId = ctx.node.id;
    const inputs = new Set(graph.connections.filter(edge => edge.toNodeId === nodeId).map(edge => edge.fromNodeId));
    const images = graph.nodes.flatMap(node => {
        if (node.type !== CanvasNodeType.Image) return [];
        const source = getNodeMediaResource(node, undefined, ctx.scope, "render");
        return source?.kind === "image" ? [{ node, source }] : [];
    });
    const references = images.filter(({ node }) => inputs.has(node.id));

    return <section className="space-y-1.5 border-t border-border pt-3">
        <h4 className="text-sm font-semibold">已确认{label} {references.length} 张</h4>
        <p className="text-xs text-muted-foreground">{description}</p>
        {references.length > 0 && <ul aria-label={label} className="flex flex-wrap gap-1.5">
            {references.map(({ node, source }) => <li key={node.id} className="min-w-0">
                <button type="button" title={node.title} aria-label={`查看${label} ${node.title}`}
                    className="overflow-hidden rounded-md border border-border focus-visible:outline-2 focus-visible:outline-ring"
                    onClick={() => void perform(() => ctx.commands.execute(nodePreviewImage, { nodeId: node.id }, { scope: ctx.scope }))}>
                    <ImageThumbnail storageKey={source.storageKey} alt={node.title} className="h-11 w-14" />
                </button>
            </li>)}
        </ul>}
        <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={() => void perform(() =>
            hostActions.canvasOpenMediaPicker({ referenceTargetId: nodeId, imageOnly: true }, ctx.scope.signal))}>
            <Upload />上传{label}
        </Button>
        <LinkPicker label="复用已确认的画布图片" action={`关联${label}`} nodes={images.filter(({ node }) => !inputs.has(node.id)).map(({ node }) => node)}
            disabled={disabled} onLink={id => void perform(() => save([connect(id, nodeId)]))} />
    </section>;
}

export function NovelCharacterContent({ ctx }: CanvasNodeContentProps) {
    const projectId = ctx.scope.projectId;
    const activeRun = useNovelProgress(state => !!projectId && !!state.runs[projectId]?.active);
    const actions = useContinuityActions(ctx);
    const { working, error, perform, save } = actions;
    const [draft, setDraft] = useState<ReadonlySnapshot<CanvasNovelCharacter>>();
    const [aliasDraft, setAliasDraft] = useState<string>();
    const profile = draft ?? ctx.node.metadata?.novelCharacter ?? emptyCharacter;
    const disabled = working || activeRun;

    async function saveProfile() {
        const name = profile.name.trim();
        const aliases = parseAliases(aliasDraft ?? profile.aliases.join("、"), name);
        await save([{ type: "update_node", id: ctx.node.id, patch: { title: `角色 · ${name}` }, metadata: {
            novelCharacter: { name, aliases, identity: profile.identity.trim(), wardrobe: profile.wardrobe.trim() },
        } }]);
        setDraft(undefined);
        setAliasDraft(undefined);
    }

    return <ContinuityCard title="人物定装" error={error} kind="character">
        <fieldset disabled={disabled} className="grid gap-2">
            <label className="grid gap-1 text-xs">角色标准名
                <input className={field} maxLength={80} value={profile.name} onChange={event => setDraft({ ...profile, name: event.target.value })} />
            </label>
            <label className="grid gap-1 text-xs">原文别名
                <input className={field} value={aliasDraft ?? profile.aliases.join("、")} placeholder="用顿号分隔"
                    onChange={event => setAliasDraft(event.target.value)} />
            </label>
            <label className="grid gap-1 text-xs">固定身份与外观
                <textarea className={field} rows={2} value={profile.identity} placeholder="年龄、脸型、发型、体型或显著特征"
                    onChange={event => setDraft({ ...profile, identity: event.target.value })} />
            </label>
            <label className="grid gap-1 text-xs">默认服装与道具
                <textarea className={field} rows={2} value={profile.wardrobe} placeholder="通常穿着与随身物件，剧情明确换装时随镜头调整"
                    onChange={event => setDraft({ ...profile, wardrobe: event.target.value })} />
            </label>
            <Button type="button" size="sm" className="justify-self-start" disabled={(!draft && aliasDraft === undefined) || !profile.name.trim() || !profile.identity.trim()}
                onClick={() => void perform(saveProfile)}>保存角色设定</Button>
        </fieldset>
        <ContinuityImages ctx={ctx} actions={actions} disabled={disabled} label="定装图"
            description="同一角色的不同角度应保持脸、年龄和体型一致。" />
    </ContinuityCard>;
}

export function NovelDesignContent({ ctx }: CanvasNodeContentProps) {
    const projectId = ctx.scope.projectId;
    const activeRun = useNovelProgress(state => !!projectId && !!state.runs[projectId]?.active);
    const actions = useContinuityActions(ctx);
    const { working, error, perform, save } = actions;
    const kind = ctx.node.type === NOVEL_NODE_TYPES.location ? "location" : "prop";
    const { noun, title, descriptionHint, continuityHint, imageHint } = designChoices[kind];
    const [draft, setDraft] = useState<ReadonlySnapshot<CanvasNovelDesign>>();
    const [aliasDraft, setAliasDraft] = useState<string>();
    const profile = draft ?? ctx.node.metadata?.novelDesign ?? emptyDesign;
    const disabled = working || activeRun;

    async function saveDesign() {
        const name = profile.name.trim();
        const aliases = parseAliases(aliasDraft ?? profile.aliases.join("、"), name);
        await save([{ type: "update_node", id: ctx.node.id, patch: { title: `${noun} · ${name}` }, metadata: {
            novelDesign: { name, aliases, description: profile.description.trim(), continuity: profile.continuity.trim() },
        } }]);
        setDraft(undefined);
        setAliasDraft(undefined);
    }

    return <ContinuityCard title={title} error={error} kind={kind}>
        <fieldset disabled={disabled} className="grid gap-2">
            <label className="grid gap-1 text-xs">{noun}标准名
                <input className={field} maxLength={80} value={profile.name} onChange={event => setDraft({ ...profile, name: event.target.value })} />
            </label>
            <label className="grid gap-1 text-xs">原文别名
                <input className={field} value={aliasDraft ?? profile.aliases.join("、")} placeholder="用顿号分隔"
                    onChange={event => setAliasDraft(event.target.value)} />
            </label>
            <label className="grid gap-1 text-xs">固定设计
                <textarea className={field} rows={2} value={profile.description} placeholder={descriptionHint}
                    onChange={event => setDraft({ ...profile, description: event.target.value })} />
            </label>
            <label className="grid gap-1 text-xs">连续性要求
                <textarea className={field} rows={2} value={profile.continuity} placeholder={continuityHint}
                    onChange={event => setDraft({ ...profile, continuity: event.target.value })} />
            </label>
            <Button type="button" size="sm" className="justify-self-start"
                disabled={(!draft && aliasDraft === undefined) || !profile.name.trim() || !profile.description.trim()}
                onClick={() => void perform(saveDesign)}>保存{title}</Button>
        </fieldset>
        <ContinuityImages ctx={ctx} actions={actions} disabled={disabled} label="设计参考图" description={imageHint} />
    </ContinuityCard>;
}

type CharacterSuggestion = CanvasNovelCharacter & { evidence: string };

export function NovelChapterSetup({ ctx, stage, busy, hasText }: {
    ctx: CanvasNodeContext;
    stage: "source" | "screenplay" | "storyboard";
    busy: boolean;
    hasText: boolean;
}) {
    const graph = useSyncExternalStore(ctx.subscribe, ctx.getSnapshot);
    const config = useConfigStore(state => state.config);
    const { working, error, perform, focus, save } = useContinuityActions(ctx);
    const nodeId = ctx.node.id;
    const scope = resolveNovelSeries(graph, nodeId);
    const chapter = scope?.chapter;
    const input = ctx.node.metadata?.novelInput;
    const sourceText = ctx.node.metadata?.content;
    const [draft, setDraft] = useState<{ start?: number; end?: number; sourceText?: string; ids: string[]; suggestions: CharacterSuggestion[]; accepted: number[]; suggested: boolean }>();
    const disabled = busy || working;
    const savedCast = scope?.chapterCast;
    const currentDraft = draft && draft.start === input?.start && draft.end === input?.end && draft.sourceText === sourceText ? draft
        : { start: input?.start, end: input?.end, sourceText, ids: [...(savedCast ?? [])], suggestions: [], accepted: [], suggested: false };
    const { suggestions, accepted, suggested } = currentDraft;
    const validIds = new Set(scope?.characters.filter(({ profile }) => profile.name.trim() && profile.identity.trim()).map(({ node }) => node.id));
    const selected = currentDraft.ids.filter(id => validIds.has(id));
    const editCast = stage === "source" || stage === "storyboard" && (!chapter || chapter.id === nodeId);
    const availableSeries = graph.nodes.filter(node => node.type === NOVEL_NODE_TYPES.series);
    const toggle = <T,>(items: readonly T[], value: T, enabled: boolean) => enabled ? [...new Set([...items, value])] : items.filter(item => item !== value);

    async function saveCast() {
        if (!scope?.series) return;
        const current = resolveNovelSeries(ctx.getSnapshot(), nodeId);
        if (current?.series?.id !== scope.series.id) throw new Error("系列连线已改变，请重新确认角色。");
        const extras: CanvasDocumentOp[] = [];
        const placed = [...ctx.getNodes()];
        const ids = new Set(current.characters.filter(entry => selected.includes(entry.node.id) && entry.profile.name.trim() &&
            entry.profile.identity.trim()).map(entry => entry.node.id));
        for (const index of accepted) {
            const { name, aliases, identity, wardrobe } = suggestions[index];
            const profile = { name, aliases, identity, wardrobe };
            if (current.characters.some(({ profile }) => [profile.name, ...profile.aliases].includes(name))) {
                throw new Error(`系列已存在「${name}」，请直接选择已有角色。`);
            }
            const character = addCharacter(ctx, scope.series, profile, placed);
            placed.push(character);
            ids.add(character.id);
            extras.push({ type: "add_node", node: character }, connect(character.id, scope.series.id));
        }
        await save([...extras, { type: "update_node", id: nodeId, metadata: { novelChapterCast: [...ids] } }]);
        setDraft(undefined);
    }

    return <section className="space-y-2 rounded-md border border-border p-2.5" aria-label="系列一致性">
        {scope?.issue ? <p role="alert" className="text-xs text-destructive">{scope.issue}</p>
            : scope?.series ? <>
                <div className="flex flex-wrap items-center justify-between gap-1 text-xs">
                    <span className="font-medium">系列一致性</span>
                    <Button type="button" className="h-7 max-w-full px-1.5" variant="ghost" size="sm"
                        onClick={() => void perform(() => focus(scope.series!.id))}>
                        <BookOpen /><span className="truncate">{scope.series.title}</span>
                    </Button>
                </div>
                <p className="break-words text-xs text-muted-foreground">{scope.settings.aspectRatio} · {novelSeriesImageSize(scope.settings).replace("x", " × ")} · {scope.settings.imageModel
                    ? modelOptionLabel(config, scope.settings.imageModel) : "待设统一首帧模型"}</p>
                {scope.settings.style && <p className="line-clamp-2 break-words text-xs text-muted-foreground">{scope.settings.style}</p>}
                {(scope.locations.length > 0 || scope.props.length > 0) && <p className="text-xs text-muted-foreground">
                    可复用场景 {scope.locations.length} · 道具 {scope.props.length}
                </p>}
                {editCast ? <details className="rounded-md border border-border px-2 py-1.5">
                    <summary className="cursor-pointer text-xs font-medium">{savedCast === undefined ? "确认本集角色" : `已确认本集角色 ${savedCast.length} 人`}</summary>
                    <fieldset disabled={disabled} className="mt-2 space-y-1.5 text-xs">
                        {scope.characters.map(({ node, profile, references }) => {
                            const count = references.filter(hasNodeMedia).length;
                            return <div key={node.id} className="flex items-center justify-between gap-2">
                                <label className="flex min-w-0 items-center gap-1.5">
                                    <input type="checkbox" checked={selected.includes(node.id)} disabled={!validIds.has(node.id)}
                                        onChange={event => setDraft({ ...currentDraft, ids: toggle(selected, node.id, event.target.checked) })} />
                                    <span className="truncate">{profile.name}</span>
                                </label>
                                <Button type="button" variant="ghost" size="sm" className="h-7 px-1.5 text-xs"
                                    onClick={() => void perform(() => focus(node.id))}>
                                    <ImageIcon />{count ? `${count} 张` : "编辑定装"}
                                </Button>
                            </div>;
                        })}
                        {stage === "source" && <Button type="button" variant="ghost" size="sm" className="px-1.5"
                            disabled={!hasText} onClick={() => void perform(async () => {
                                const result = await hostActions.nodeSuggestNovelCast({ nodeId }, ctx.scope.signal);
                                setDraft({ ...currentDraft, ids: [...new Set([...selected, ...result.existingCharacterIds])],
                                    suggestions: result.suggestedCharacters, accepted: [], suggested: true });
                            })}>
                            <UserRound />从本集原文提取角色
                        </Button>}
                        {suggested && suggestions.length === 0 && <p role="status" className="text-muted-foreground">角色提取已完成，请检查所选角色。</p>}
                        {suggestions.map((profile, index) => <label key={profile.name} className="flex gap-2 rounded-md border border-border p-1.5">
                            <input type="checkbox" checked={accepted.includes(index)} className="mt-0.5 self-start"
                                onChange={event => setDraft({ ...currentDraft, accepted: toggle(accepted, index, event.target.checked) })} />
                            <span className="space-y-1">
                                <strong className="block">新角色 · {profile.name}</strong>
                                <span className="block break-words text-muted-foreground">{profile.identity}</span>
                                {profile.wardrobe && <span className="block break-words text-muted-foreground">{profile.wardrobe}</span>}
                                {profile.evidence && <span className="block break-words text-muted-foreground">原文依据 · {profile.evidence}</span>}
                            </span>
                        </label>)}
                        <Button type="button" variant="outline" size="sm" onClick={() => void perform(saveCast)}>保存本集角色</Button>
                        {!selected.length && !accepted.length && <p className="text-muted-foreground">保存空名单表示本集无出镜角色。</p>}
                    </fieldset>
                </details> : <p className="text-xs text-muted-foreground">本集角色{savedCast === undefined ? "待确认" : `已确认 ${savedCast.length} 人`}</p>}
            </> : (stage === "source" || stage === "storyboard") && <>
                <p className="text-xs text-muted-foreground">分集短剧可先连接系列设定，复用角色定装及统一首帧规格。</p>
                <div className="flex flex-wrap gap-2">
                    <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={() => void perform(async () => {
                        const series = positionNovelParent(createCanvasNode(NOVEL_NODE_TYPES.series, ctx.node.position, { novelSeries: defaultNovelSeries }),
                            ctx.node, ctx.getNodes());
                        await save([{ type: "add_node", node: series }, connect(series.id, nodeId)]);
                        await focus(series.id);
                    })}><Plus />新建系列设定</Button>
                </div>
                <LinkPicker label="画布已有系列" action="连接系列" nodes={availableSeries} disabled={disabled}
                    onLink={id => void perform(() => save([connect(id, nodeId)]))} />
            </>}
        {error && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
    </section>;
}
