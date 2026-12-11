import { z } from "zod";
import { novelShotProductionSchema, novelShotSchema, type CanvasNodeMetadata, type CanvasNovelShot } from "@infinite-canvas/shared/canvas/schema/canvas";
import { requestImageQuestion } from "@workbench/services/api/image";
import { requestNativeMuseText } from "@workbench/services/api/muse-spark";
import { parseNovelScreenplay } from "./novel-screenplay";
import { getModelConfigIssue, modelCapabilityOf, resolveModelForCapability, useConfigStore } from "@workbench/stores/use-config-store";
import { checkStoryboardScenes, readStoryboardResult } from "../../../../../chongwu/agent/novel-storyboard-spec.mjs";
import { novelWritingRequest, readNovelCharacterResult } from "../../../../../chongwu/agent/novel-writing-spec.mjs";

export const MAX_NOVEL_SOURCE_CHARS = 24_000;
export const MAX_NOVEL_SHOTS = 12;
const maxNovelFileBytes = 8 * 1024 * 1024;
const maxNotesChars = 2_000;

export type NovelChapter = { title: string; start: number; end: number };
export type NovelTextProvider = NonNullable<CanvasNodeMetadata["novelTextProvider"]>;
export const defaultNovelTextProvider: NovelTextProvider = import.meta.env.VITE_CHONGWU_LOCAL === "1" ? "codex" : "channel";
type NovelSeriesDesign = {
    id: string;
    name: string;
    aliases: readonly string[];
    description: string;
    continuity?: string;
};
export type NovelSeriesWritingContext = {
    title: string;
    style: string;
    aspectRatio: string;
    characters: readonly { id: string; name: string; aliases: readonly string[]; identity: string; wardrobe: string }[];
    locations?: readonly NovelSeriesDesign[];
    props?: readonly NovelSeriesDesign[];
};
type NovelWritingOptions = { provider?: NovelTextProvider; model?: string; instructions?: string; series?: NovelSeriesWritingContext; signal?: AbortSignal };
type NovelStoryboardOptions = NovelWritingOptions & { shotCount?: number };

const requiredText = z.string().trim().min(1);
const characterSuggestionSchema = z.object({
    name: requiredText,
    aliases: z.array(requiredText),
    identity: z.string().trim(),
    wardrobe: z.string().trim(),
    evidence: requiredText,
}).strict();
export type NovelCharacterSuggestion = z.infer<typeof characterSuggestionSchema>;
export type NovelCharacterSuggestions = { existingCharacterIds: string[]; suggestions: NovelCharacterSuggestion[] };

const generatedShotSchema = novelShotSchema.extend({
    shotNumber: z.number().int(),
    title: requiredText.max(80),
    imagePrompt: requiredText.max(1_600),
    videoPrompt: requiredText.max(2_200),
    production: novelShotProductionSchema.extend({
        sceneId: requiredText,
        scale: requiredText,
        angle: requiredText,
        movement: requiredText,
        visual: requiredText,
        dialogue: z.array(z.object({ speaker: requiredText, text: requiredText, delivery: z.string().trim().optional() }).strict()),
    }).strict(),
}).strict();

export async function readNovelFile(file: File, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    if (!/\.(?:txt|md)$/i.test(file.name)) throw new Error("请选择 TXT 或 Markdown 文件。");
    if (!file.size) throw new Error("文件是空的。");
    if (file.size > maxNovelFileBytes) throw new Error("文件超过 8 MiB，请拆成多个文本文件后再选择。");
    const bytes = new Uint8Array(await file.arrayBuffer());
    signal?.throwIfAborted();
    const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le"
        : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : undefined;
    let text: string;
    try {
        text = new TextDecoder(utf16 ?? "utf-8", { fatal: true }).decode(bytes);
    } catch {
        if (utf16) throw new Error("文件的 UTF-16 编码无法读取。");
        try { text = new TextDecoder("gb18030", { fatal: true }).decode(bytes); }
        catch { throw new Error("无法读取文件编码，请另存为 UTF-8 文本后重试。"); }
    }
    if (/\u0000/u.test(text)) throw new Error("文件含有非文本内容，请另存为 UTF-8 文本后重试。");
    if (!text.trim()) throw new Error("文件没有可用的文本。");
    return text.replace(/\r\n?/g, "\n");
}

const chapterNumber = /^第[零〇一二三四五六七八九十百千万两\d０-９]+[章节回卷幕部集篇]/u;
const chapterSeparator = /^(?:$|[\s：:、·—–-])/u;
const chapterTitle = /^(?:(?:序章|楔子|序言|前言|引子|终章|尾声|后记|番外)(?:$|[\s：:、·])|(?:chapter|part)\s+(?:\d+|[ivxlcdm]+)\b|(?:prologue|epilogue)(?:$|[\s:]))/iu;

export function findNovelChapters(text: string): NovelChapter[] {
    if (!text.trim()) return [];
    const explicit: Array<{ title: string; start: number }> = [];
    const markdown: Array<{ title: string; start: number }> = [];
    for (const line of text.matchAll(/[^\r\n]+/g)) {
        const content = line[0].trim();
        if (content.length > 120) continue;
        const marker = /^#{1,6}[\t ]+/.exec(content);
        const title = content.slice(marker?.[0].length ?? 0).replace(/[\t ]+#+$/, "");
        const numbered = chapterNumber.exec(title);
        if (chapterTitle.test(title) || numbered && (marker || chapterSeparator.test(title.slice(numbered[0].length)))) {
            explicit.push({ title, start: line.index });
        }
        if (marker && title) markdown.push({ title, start: line.index });
    }
    const headings = explicit.length ? explicit : markdown;
    if (!headings.length) return [{ title: "全文", start: 0, end: text.length }];
    if (text.slice(0, headings[0].start).trim()) headings.unshift({ title: "卷首", start: 0 });
    else headings[0].start = 0;
    return headings.map(({ title, start }, index) => ({ title, start, end: headings[index + 1]?.start ?? text.length }));
}

export function selectNovelText(text: string, start = 0, end = text.length): string {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > text.length || start >= end) {
        throw new Error("请选择有效的文本范围。");
    }
    if (end - start > MAX_NOVEL_SOURCE_CHARS) {
        throw new Error(`本次选段超过 ${MAX_NOVEL_SOURCE_CHARS.toLocaleString("zh-CN")} 字符，请按章节或较短范围分次处理。`);
    }
    const selected = text.slice(start, end);
    if (!selected.trim()) throw new Error("所选范围没有可用的文本。");
    return selected;
}

function validateShotCount(count: number | undefined) {
    if (count !== undefined && (!Number.isInteger(count) || count < 1 || count > MAX_NOVEL_SHOTS)) {
        throw new Error(`镜头数量需要在 1 到 ${MAX_NOVEL_SHOTS} 之间。`);
    }
}

export function parseNovelStoryboard(result: string, expectedCount?: number, screenplay = "", series?: NovelSeriesWritingContext): CanvasNovelShot[] {
    validateShotCount(expectedCount);
    let data: unknown[];
    try { data = readStoryboardResult(result, expectedCount); }
    catch (error) {
        if (error instanceof SyntaxError) throw new Error("模型没有返回可读取的分镜 JSON 数组。");
        throw error;
    }
    const knownIds = series && new Set(series.characters.map(({ id }) => id));
    const locations = new Set(series?.locations?.map(({ id }) => id));
    const props = new Set(series?.props?.map(({ id }) => id));
    const shots = data.map((item, index) => {
        const parsed = generatedShotSchema.safeParse(item);
        if (!parsed.success) {
            const field = parsed.error.issues[0]?.path.join(".");
            throw new Error(`第 ${index + 1} 个镜头缺少有效的拍摄信息${field ? `（${field}）` : ""}，请重新生成分镜。`);
        }
        const { shotNumber: _shotNumber, ...shot } = parsed.data;
        const { characters: cast, locationId, propIds } = shot.production;
        if (knownIds && (!cast || new Set(cast).size !== cast.length || cast.some(id => !knownIds.has(id)))) {
            throw new Error(`第 ${index + 1} 个镜头的出场名单缺失、重复或包含未确认的角色。请检查本章角色后重新生成。`);
        }
        if ((locations.size && locationId === undefined) || (locationId != null && !locations.has(locationId))) {
            throw new Error(`第 ${index + 1} 个镜头没有明确场景，或使用了系列中不存在的场景。请检查场景设定后重新生成。`);
        }
        if ((props.size && propIds === undefined) || (propIds && (new Set(propIds).size !== propIds.length || propIds.some(id => !props.has(id))))) {
            throw new Error(`第 ${index + 1} 个镜头的道具名单缺失、重复或包含系列中不存在的道具。请检查道具设定后重新生成。`);
        }
        return shot;
    });
    checkStoryboardScenes(screenplay, shots.map(shot => shot.production.sceneId));
    return shots;
}

const characterKey = (name: string) => name.normalize("NFKC").trim().toLowerCase();

export function parseNovelCharacterSuggestions(result: string, source: string, series?: NovelSeriesWritingContext): NovelCharacterSuggestions {
    let raw: unknown[];
    try { raw = readNovelCharacterResult(result); }
    catch { throw new Error("模型没有返回可读取的章节角色列表。"); }
    const known = new Map<string, string[]>();
    for (const character of series?.characters ?? []) {
        for (const label of [character.name, ...character.aliases].map(characterKey).filter(Boolean)) {
            const ids = known.get(label) ?? [];
            if (!ids.includes(character.id)) known.set(label, [...ids, character.id]);
        }
    }
    const existing = new Set<string>();
    const suggestions: NovelCharacterSuggestion[] = [];
    for (const [index, item] of raw.entries()) {
        const parsed = characterSuggestionSchema.safeParse(item);
        if (!parsed.success) throw new Error(`第 ${index + 1} 个角色的建议格式不完整，请重新梳理。`);
        const draft = parsed.data;
        const labels = new Map([draft.name, ...draft.aliases].filter(name => source.includes(name)).map(name => [characterKey(name), name]));
        const quotedName = [...labels.values()].find(name => draft.evidence.includes(name));
        if (!quotedName || !source.includes(draft.evidence)) {
            throw new Error(`角色「${draft.name}」缺少可核对的原文称呼或引文，请重新梳理或手动添加。`);
        }
        const matchedIds = new Set([...labels.keys()].flatMap(label => known.get(label) ?? []));
        if (matchedIds.size > 1) throw new Error(`角色「${draft.name}」与多份档案重名，请手动确认本章角色。`);
        if (matchedIds.size === 1) {
            for (const id of matchedIds) existing.add(id);
            continue;
        }
        const matches = suggestions.filter(role => [role.name, ...role.aliases].some(name => labels.has(characterKey(name))));
        if (matches.length > 1) throw new Error(`角色「${draft.name}」的称呼与多个建议重叠，请手动确认本章角色。`);
        const previous = matches[0];
        const name = previous?.name ?? labels.get(characterKey(draft.name)) ?? quotedName;
        const aliases = [...new Map([...(previous?.aliases ?? []), ...labels.values()].map(alias => [characterKey(alias), alias])).entries()]
            .filter(([key]) => key !== characterKey(name)).map(([, alias]) => alias);
        if (previous) {
            previous.aliases = aliases;
            previous.identity ||= draft.identity;
            previous.wardrobe ||= draft.wardrobe;
        } else {
            suggestions.push({ ...draft, name, aliases });
        }
    }
    return { existingCharacterIds: [...existing], suggestions };
}

async function writeNovelText(stage: "characters" | "screenplay" | "storyboard", source: string, options: NovelStoryboardOptions): Promise<string> {
    options.signal?.throwIfAborted();
    const selected = selectNovelText(source);
    const notes = options.instructions?.trim() ?? "";
    if (notes.length > maxNotesChars) throw new Error(`改编要求最多 ${maxNotesChars} 字符。`);
    const input = { stage, source: selected, instructions: notes, shotCount: options.shotCount, series: options.series };
    if (options.provider === "codex") {
        const response = await fetch("/cw/agent/novel-text", {
            method: "POST", redirect: "error", signal: options.signal,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(input),
        }).catch(() => {
            options.signal?.throwIfAborted();
            throw new Error("本机 Codex 服务暂不可达，请检查崇伍画布是否正常启动。");
        });
        const result = await response.json().catch(() => null);
        options.signal?.throwIfAborted();
        if (!response.ok || typeof result?.text !== "string") {
            throw new Error(typeof result?.error === "string" ? result.error : "本机 Codex 没有返回可用正文。");
        }
        return result.text.trim();
    }
    const { system, text } = novelWritingRequest(input);
    if (options.provider === "muse") return requestNativeMuseText(`${system}\n${text}`, options.signal);
    const { config } = useConfigStore.getState();
    const model = options.model ?? resolveModelForCapability(config, config.textModel || config.model, "text");
    if (!model) throw new Error("请先在渠道设置中选择文本模型。");
    const capability = modelCapabilityOf(config, model);
    if (capability && capability !== "text") throw new Error("请选择文本模型。");
    const issue = getModelConfigIssue(config, model);
    if (issue) throw new Error(issue.message);
    const result = await requestImageQuestion(
        { ...config, model, systemPrompt: system },
        [{ role: "user", content: text }],
        () => undefined, { signal: options.signal },
    );
    options.signal?.throwIfAborted();
    return result.trim();
}

export async function generateNovelScreenplay(source: string, options: NovelWritingOptions = {}) {
    const screenplay = parseNovelScreenplay(await writeNovelText("screenplay", source, options));
    if (options.series) {
        const names = new Set(options.series.characters.map(({ name }) => name.trim()));
        const unlisted = screenplay.characters.map(({ name }) => name.trim()).filter(name => !names.has(name));
        if (unlisted.length) throw new Error(`剧本包含本章未确认的角色「${unlisted.join("、")}」。请先在小说原文节点补齐章节角色。`);
    }
    return screenplay;
}

export async function generateNovelStoryboard(screenplay: string, options: NovelStoryboardOptions = {}): Promise<CanvasNovelShot[]> {
    const { shotCount } = options;
    validateShotCount(shotCount);
    const result = await writeNovelText("storyboard", screenplay, options);
    return parseNovelStoryboard(result, shotCount, screenplay, options.series);
}

export async function suggestNovelCharacters(source: string, options: NovelWritingOptions = {}): Promise<NovelCharacterSuggestions> {
    const result = await writeNovelText("characters", source, options);
    return parseNovelCharacterSuggestions(result, source, options.series);
}
