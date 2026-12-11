import { useState } from "react";
import { ArrowUpRight, Plus, Trash2 } from "lucide-react";
import type { ReadonlyCanvasNode } from "@infinite-canvas/plugin-sdk";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import type { CanvasNovelScreenplay, CanvasNovelShot } from "@infinite-canvas/shared/canvas/schema/canvas";
import { CanvasDialog } from "@workbench/components/canvas/canvas-dialog";
import { resolveNovelShotDesigns, type NovelSeriesContext } from "@workbench/lib/canvas/novel-series";

export const productionField = "w-full min-w-0 rounded-md border border-border bg-background px-2.5 py-1.5 text-sm text-foreground";

const beatLabels = { action: "动作", dialogue: "对白", voiceover: "旁白", sound: "声音" } as const;
type Scene = CanvasNovelScreenplay["scenes"][number];
type Beat = Scene["beats"][number];

export function ScreenplayDialog({ screenplay, disabled, onClose, onSave }: {
    screenplay: NonNullable<NonNullable<ReadonlyCanvasNode["metadata"]>["novelScreenplay"]>;
    disabled: boolean;
    onClose: () => void;
    onSave: (screenplay: CanvasNovelScreenplay) => Promise<void>;
}) {
    const [draft, setDraft] = useState(() => structuredClone(screenplay) as CanvasNovelScreenplay);
    const [selected, setSelected] = useState(0);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState("");
    const scene = draft.scenes[selected];
    const updateScene = (patch: Partial<Scene>) => setDraft(previous => ({
        ...previous, scenes: previous.scenes.map((value, index) => index === selected ? { ...value, ...patch } : value),
    }));
    const updateBeat = (index: number, patch: Partial<Beat>) => updateScene({
        beats: scene.beats.map((beat, current) => current === index ? { ...beat, ...patch } : beat),
    });
    const updateCharacter = (index: number, patch: Partial<CanvasNovelScreenplay["characters"][number]>) => {
        const name = draft.characters[index].name;
        const replacement = patch.name;
        setDraft({
            ...draft,
            characters: draft.characters.map((character, current) => current === index ? { ...character, ...patch } : character),
            scenes: replacement === undefined ? draft.scenes : draft.scenes.map(value => ({
                ...value,
                characters: value.characters.map(character => character === name ? replacement : character),
                beats: value.beats.map(beat => beat.speaker === name ? { ...beat, speaker: replacement } : beat),
            })),
        });
    };
    async function save() {
        setSaving(true);
        setError("");
        try {
            await onSave({ ...draft, scenes: draft.scenes.map(value => ({
                ...value, beats: value.beats.map(beat => beat.kind === "dialogue" || beat.kind === "voiceover"
                    ? beat : { kind: beat.kind, text: beat.text }),
            })) });
            onClose();
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : "剧本暂时无法保存。");
        } finally {
            setSaving(false);
        }
    }

    return <CanvasDialog title="改编剧本" open width={1060} onClose={() => { if (!saving) onClose(); }}>
        <fieldset disabled={disabled || saving} className="space-y-4">
            <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
                <label className="grid gap-1 text-xs">剧本名称<input className={productionField} value={draft.title}
                    onChange={event => setDraft({ ...draft, title: event.target.value })} /></label>
                <label className="grid gap-1 text-xs">一句话梗概<input className={productionField} value={draft.logline}
                    onChange={event => setDraft({ ...draft, logline: event.target.value })} /></label>
            </div>
            {!!draft.characters.length && <details className="rounded-md border border-border px-3 py-2">
                <summary className="cursor-pointer text-sm font-medium">人物设定 · {draft.characters.length} 人</summary>
                <div className="mt-3 space-y-2">
                    {draft.characters.map((character, index) => <div key={index} className="grid gap-2 sm:grid-cols-[8rem_minmax(0,1fr)_minmax(0,2fr)]">
                        <label className="grid gap-1 text-xs">姓名<input className={productionField} value={character.name}
                            onChange={event => updateCharacter(index, { name: event.target.value })} /></label>
                        <label className="grid gap-1 text-xs">角色与动机<input className={productionField} value={character.role}
                            onChange={event => updateCharacter(index, { role: event.target.value })} /></label>
                        <label className="grid gap-1 text-xs">外观与连续性<input className={productionField} value={character.continuity}
                            onChange={event => updateCharacter(index, { continuity: event.target.value })} /></label>
                    </div>)}
                </div>
            </details>}
            {scene && <section className="space-y-3 rounded-md border border-border p-3" aria-label="分场剧本">
                <div className="grid gap-2 sm:grid-cols-[minmax(0,2fr)_max-content_minmax(0,1fr)_minmax(0,1fr)]">
                    <label className="grid gap-1 text-xs">场次
                        <select className={productionField} value={selected} onChange={event => setSelected(Number(event.target.value))}>
                            {draft.scenes.map((value, index) => <option value={index} key={value.sceneNumber}>第 {value.sceneNumber} 场 · {value.location}</option>)}
                        </select>
                    </label>
                    <label className="grid gap-1 text-xs">内外景
                        <select className={productionField} value={scene.environment} onChange={event => updateScene({ environment: event.target.value as Scene["environment"] })}>
                            {(["内景", "外景", "内外景"] as const).map(value => <option key={value}>{value}</option>)}
                        </select>
                    </label>
                    <label className="grid gap-1 text-xs">地点<input className={productionField} value={scene.location}
                        onChange={event => updateScene({ location: event.target.value })} /></label>
                    <label className="grid gap-1 text-xs">时间<input className={productionField} value={scene.time}
                        onChange={event => updateScene({ time: event.target.value })} /></label>
                </div>
                {!!draft.characters.length && <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                    <span className="font-medium">出场人物</span>
                    {draft.characters.filter(character => character.name.trim()).map((character, index) => <label key={index} className="inline-flex items-center gap-1.5">
                        <input type="checkbox" checked={scene.characters.includes(character.name)} onChange={event => updateScene({
                            characters: event.target.checked ? [...scene.characters, character.name] : scene.characters.filter(value => value !== character.name),
                        })} />{character.name}
                    </label>)}
                </div>}
                <div className="grid gap-2 sm:grid-cols-3">
                    {([["objective", "人物目标"], ["obstacle", "冲突与障碍"], ["turn", "场尾转折"]] as const).map(([key, title]) =>
                        <label key={key} className="grid gap-1 text-xs">{title}<textarea className={productionField} rows={2} value={scene[key]}
                            onChange={event => updateScene({ [key]: event.target.value })} /></label>)}
                </div>
                <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className="text-sm font-medium">场内动作与台词</h3>
                        <Button variant="outline" type="button" size="sm" onClick={() => updateScene({ beats: [...scene.beats, { kind: "action", text: "" }] })}>
                            <Plus />添加段落
                        </Button>
                    </div>
                    {scene.beats.map((beat, index) => {
                        const speech = beat.kind === "voiceover" || beat.kind === "dialogue";
                        return <div key={index} className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2 rounded-md bg-muted/35 p-2">
                            <div className="space-y-2">
                                <div className="flex flex-wrap gap-2">
                                    <select aria-label={`段落 ${index + 1} 类型`} className={`${productionField} !w-auto`} value={beat.kind}
                                        onChange={event => updateBeat(index, { kind: event.target.value as Beat["kind"] })}>
                                        {Object.entries(beatLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                                    </select>
                                    {speech && <>
                                        <input aria-label={`段落 ${index + 1} 说话人`} placeholder="说话人" className={`${productionField} !w-28`} value={beat.speaker ?? ""}
                                            onChange={event => updateBeat(index, { speaker: event.target.value })} />
                                        <input aria-label={`段落 ${index + 1} 表演提示`} placeholder="表演提示" className={`${productionField} !w-36`} value={beat.delivery ?? ""}
                                            onChange={event => updateBeat(index, { delivery: event.target.value })} />
                                    </>}
                                </div>
                                <textarea aria-label={`段落 ${index + 1} 正文`} className={productionField} rows={2} value={beat.text}
                                    onChange={event => updateBeat(index, { text: event.target.value })} />
                            </div>
                            <Button type="button" variant="ghost" size="icon-sm" aria-label={`删除段落 ${index + 1}`}
                                onClick={() => updateScene({ beats: scene.beats.filter((_, current) => index !== current) })}><Trash2 /></Button>
                        </div>;
                    })}
                </div>
                <label className="grid gap-1 text-xs">场景连续性<textarea className={productionField} rows={2} value={scene.continuity}
                    onChange={event => updateScene({ continuity: event.target.value })} /></label>
            </section>}
        </fieldset>
        <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
            {error && <p className="mr-auto text-sm text-destructive" role="alert">{error}</p>}
            <Button type="button" variant="ghost" disabled={saving} onClick={onClose}>取消</Button>
            <Button type="button" disabled={disabled || saving} onClick={() => void save()}>{saving ? "正在保存…" : "保存剧本"}</Button>
        </div>
    </CanvasDialog>;
}

type Shot = NonNullable<NonNullable<ReadonlyCanvasNode["metadata"]>["novelShots"]>[number];
type DialogueLine = NonNullable<CanvasNovelShot["production"]>["dialogue"][number];

export function formatShotDialogue(dialogue: readonly Readonly<DialogueLine>[]) {
    return dialogue.map(line => `${line.speaker}${line.delivery ? `（${line.delivery}）` : ""}：${line.text}`).join("\n");
}

function timecode(seconds: number) {
    return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

export function StoryboardDialog({ shots, shotNodes, series, onFocus, onClose }: {
    shots: readonly Shot[];
    shotNodes: readonly ReadonlyCanvasNode[];
    series?: NovelSeriesContext;
    onFocus: (nodeId: string) => void;
    onClose: () => void;
}) {
    const nodes = new Map(shotNodes.map(node => [node.metadata?.novelShotCard?.index, node]));
    const showDesign = Boolean(series?.locations.length || series?.props.length);
    const widths = showDesign ? [10, 5, 7, 6, 7, 16, 11, 8, 10, 8, 8, 4] : [11, 5, 8, 7, 7, 19, 9, 11, 9, 10, 4];
    let elapsed = 0;
    const cell = "whitespace-pre-wrap break-words px-2.5 py-2 align-top";
    return <CanvasDialog title="分镜表" open width={1540} onClose={onClose}>
        <p className="mb-3 text-sm text-muted-foreground">{shots.length} 镜 · 总时长 {timecode(shots.reduce((total, shot) => total + shot.seconds, 0))}</p>
        <div className="max-h-[min(70dvh,48rem)] overflow-auto rounded-md border border-border" tabIndex={0} aria-label="分镜表，可横向滚动">
            <table aria-label="分镜表" className="w-full min-w-[1250px] table-fixed border-collapse text-left text-sm leading-relaxed">
                <colgroup>{widths.map((width, index) => <col key={index} style={{ width: `${width}%` }} />)}</colgroup>
                <thead className="sticky top-0 z-10 bg-muted text-xs">
                    <tr>{["镜号", "场次", "景别 / 机位", "运镜", "时长 / 时间码", "画面内容", ...(showDesign ? ["场景 / 道具"] : []), "旁白", "台词", "声音 / 转场", "连续性", "镜头"].map(label =>
                        <th key={label} scope="col" className="border-b border-border px-2.5 py-2 font-medium">{label}</th>)}</tr>
                </thead>
                <tbody>{shots.map((shot, index) => {
                    const production = shot.production;
                    const start = elapsed;
                    elapsed += shot.seconds;
                    const linkedNode = nodes.get(index);
                    const design = showDesign ? resolveNovelShotDesigns(series, shot, linkedNode?.metadata?.novelDesignOverrides) : undefined;
                    return <tr key={index} className="border-b border-border last:border-0 even:bg-muted/30">
                        <th scope="row" className={`${cell} font-semibold`}><span className="mr-1 tabular-nums">{String(index + 1).padStart(2, "0")}</span>{shot.title}</th>
                        <td className={cell}>{production?.sceneId || "—"}</td>
                        <td className={cell}>{[production?.scale, production?.angle].filter(Boolean).join("\n") || "—"}</td>
                        <td className={cell}>{production?.movement || "—"}</td>
                        <td className={`${cell} whitespace-nowrap tabular-nums`}>{shot.seconds} 秒<br /><small className="text-muted-foreground">{timecode(start)}–{timecode(elapsed)}</small></td>
                        <td className={cell}>{production?.visual || shot.imagePrompt || "—"}</td>
                        {design && <td className={cell}>
                            {design.location?.profile.name && <div>{design.location.profile.name}</div>}
                            {design.props.length > 0 && <div className="text-muted-foreground">{design.props.map(prop => prop.profile.name).join("、")}</div>}
                            {(design.unresolvedLocation || design.unresolvedProps.length > 0) && <div className="text-destructive">有引用需要更新</div>}
                            {!design.location && !design.props.length && !design.unresolvedLocation && !design.unresolvedProps.length && "—"}
                        </td>}
                        <td className={cell}>{production?.narration || "—"}</td>
                        <td className={cell}>{production?.dialogue.length ? formatShotDialogue(production.dialogue) : "—"}</td>
                        <td className={cell}>{[production?.sound, production?.transition].filter(Boolean).join("\n") || "—"}</td>
                        <td className={cell}>{production?.continuity || "—"}</td>
                        <td className={cell}>{linkedNode && <Button type="button" variant="ghost" size="icon-sm"
                            aria-label={`定位镜头 ${index + 1}`} title={`定位镜头 ${index + 1}`} onClick={() => onFocus(linkedNode.id)}><ArrowUpRight /></Button>}</td>
                    </tr>;
                })}</tbody>
            </table>
        </div>
    </CanvasDialog>;
}
