import type { CanvasNovelShot } from "@infinite-canvas/shared/canvas/schema/canvas";
import type { ReadonlySnapshot } from "@infinite-canvas/plugin-sdk";
import { formatConfigReference } from "@infinite-canvas/shared/canvas/config-references";

type ShotPromptInput = ReadonlySnapshot<Pick<CanvasNovelShot, "imagePrompt" | "videoPrompt" | "seconds" | "production">>;

const line = (label: string, value: string) => value.trim() ? `${label}：${value.trim()}` : "";

export function hasNovelShotPrompt(shot: ShotPromptInput, kind: "image" | "video") {
    return Boolean(shot.production?.visual.trim() || (kind === "image" ? shot.imagePrompt : shot.videoPrompt).trim());
}

export function novelShotImagePrompt(shot: ShotPromptInput) {
    const { imagePrompt, production } = shot;
    if (!production) return imagePrompt;
    return [
        "制作一张镜头首帧。只呈现动作开始时能够看见的画面；如有参考图，保持其中的人物身份。",
        line("景别", production.scale),
        line("机位与角度", production.angle),
        line("镜头动作（只画起点）", production.visual),
        line("人物、道具和场景连续性", production.continuity),
        line("光线与构图补充", imagePrompt),
    ].filter(Boolean).join("\n");
}

export function novelShotVideoPrompt(shot: ShotPromptInput, characters: readonly { id: string; title: string }[] = [], composer = false, referenceOnly = characters.length > 0, seriesDesign = false) {
    const { production, seconds, videoPrompt } = shot;
    const direction = referenceOnly
        ? `制作一条连续 ${seconds} 秒的镜头。按分镜构造独立的开场和结束画面。${seriesDesign ? "按标注使用人物、场景和道具参考，独立构造首尾帧。" : "附件只用于角色身份、外貌与服装，不用作首帧或尾帧。"}`
        : `制作一条连续 ${seconds} 秒的镜头。从给定首帧接起，遵守分镜中的动作、运镜和声音。`;
    const casting = referenceOnly ? characters.map(({ id, title }, index) => {
        const label = composer ? formatConfigReference(id) : `图片${index + 1}`;
        return `${label}：${JSON.stringify(title.replaceAll("@[node:", "@［node:"))}`;
    }).join("\n") : "";
    const vocal = referenceOnly ? "按分镜以普通话说出已写明的旁白或台词，不补写内容。旁白为画外音。" : "";
    if (!production) return referenceOnly ? [direction, casting, vocal, videoPrompt].filter(Boolean).join("\n") : videoPrompt;
    const dialogue = production.dialogue.filter(item => item.speaker.trim() && item.text.trim())
        .map(item => `${item.speaker.trim()}${item.delivery?.trim() ? `（${item.delivery.trim()}）` : ""}：${item.text.trim()}`);
    return [
        direction,
        casting,
        vocal,
        line("景别", production.scale),
        line("机位与角度", production.angle),
        line("运镜", production.movement),
        line("画面与动作", production.visual),
        line("人物、道具和场景连续性", production.continuity),
        line("旁白（画外音）", production.narration || "无"),
        line("角色台词（按出声顺序）", dialogue.join("；") || "无"),
        line("环境声、拟音和音乐", production.sound),
        line("剪辑衔接（只处理可供剪辑的边界，镜头中途保持连续）", production.transition),
        line("表演和节奏补充", videoPrompt),
    ].filter(Boolean).join("\n");
}
