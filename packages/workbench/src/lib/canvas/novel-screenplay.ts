import type { ReadonlySnapshot } from "@infinite-canvas/plugin-sdk";
import { novelScreenplaySchema, type CanvasNovelScreenplay } from "@infinite-canvas/shared/canvas/schema/novel-screenplay";

const beatLabels = { action: "动作", dialogue: "对白", voiceover: "旁白", sound: "声音" };

export function formatNovelSceneId(sceneNumber: number) {
    return `S${String(sceneNumber).padStart(2, "0")}`;
}

/** Keep the screenplay legible to the storyboard stage, text tools, copy and export. */
export function formatNovelScreenplay(screenplay: ReadonlySnapshot<CanvasNovelScreenplay>): string {
    const { title, logline, characters, scenes } = screenplay;
    const characterLines = characters.filter(({ name }) => name.trim()).map(({ name, role, continuity }) =>
        [name.trim(), role.trim(), continuity.trim() && `连续性：${continuity.trim()}`].filter(Boolean).join(" · "),
    );
    const sceneLines = scenes.map(scene => {
        const { sceneNumber, environment, location, time, characters: cast, objective, obstacle, turn, beats, continuity } = scene;
        const heading = [formatNovelSceneId(sceneNumber), environment, location.trim(), time.trim()].filter(Boolean).join(" · ");
        const notes = [
            cast.length && `出场：${cast.join("、")}`,
            objective.trim() && `场次目标：${objective.trim()}`,
            obstacle.trim() && `阻力：${obstacle.trim()}`,
            turn.trim() && `场末转折：${turn.trim()}`,
        ];
        const beatLines = beats.filter(({ text }) => text.trim()).map(({ kind, text, speaker, delivery }) => {
            const cue = speaker?.trim() ? ` · ${speaker.trim()}` : "";
            const direction = delivery?.trim() ? `（${delivery.trim()}）` : "";
            return `${beatLabels[kind]}${cue}${direction}：${text.trim()}`;
        });
        return [heading, ...notes, ...beatLines, continuity.trim() && `场间连续性：${continuity.trim()}`].filter(Boolean).join("\n");
    });
    return [title.trim(), logline.trim() && `一句话剧情：${logline.trim()}`, characterLines.length && ["人物与连续性", ...characterLines].join("\n"), ...sceneLines].filter(Boolean).join("\n\n");
}

export function parseNovelScreenplay(result: string): CanvasNovelScreenplay {
    const response = result.trim();
    const fenced = /^\x60{3}(?:json)?[\t ]*\r?\n([\s\S]+?)\r?\n\x60{3}$/i.exec(response);
    let data: unknown;
    try {
        data = JSON.parse(fenced?.[1] ?? response);
    } catch {
        throw new Error("模型未返回可读取的结构化剧本。请重新生成，或直接编辑已有剧本。");
    }
    const parsed = novelScreenplaySchema.safeParse(data);
    if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const sceneIndex = issue?.path[0] === "scenes" ? issue.path[1] : undefined;
        const scope = typeof sceneIndex === "number" ? `剧本第 ${sceneIndex + 1} 场` : "剧本";
        throw new Error(`${scope}的结构不完整。请重新生成，或直接编辑已有剧本。`);
    }
    const screenplay = parsed.data;
    if (!screenplay.title.trim() || !screenplay.logline.trim() || !screenplay.scenes.length) {
        throw new Error("剧本缺少片名、一句话剧情或场次。");
    }
    const names = new Set(screenplay.characters.map(character => character.name.trim()));
    if (names.has("") || names.size !== screenplay.characters.length || screenplay.characters.some(character => !character.role.trim())) {
        throw new Error("剧本人物缺少姓名或人物关系，或同一人物使用了重复的姓名。");
    }
    for (const [index, scene] of screenplay.scenes.entries()) {
        const label = formatNovelSceneId(index + 1);
        if (scene.sceneNumber !== index + 1 || !scene.location.trim() || !scene.time.trim()) {
            throw new Error(`${label} 的场号、地点或时段不完整。`);
        }
        if (!scene.objective.trim() || !scene.obstacle.trim() || !scene.turn.trim()) {
            throw new Error(`${label} 缺少场次目标、阻力或场末变化。`);
        }
        if (!scene.beats.some(beat => beat.kind === "action") || scene.beats.some(beat => !beat.text.trim())) {
            throw new Error(`${label} 缺少可拍动作，或有未填写的动作、台词与声音节拍。`);
        }
        if (scene.characters.some(name => !names.has(name.trim())) || scene.beats.some(beat => {
            const speaker = beat.speaker?.trim();
            return (beat.kind === "dialogue" && (!speaker || !names.has(speaker))) || (beat.kind === "voiceover" && !speaker);
        })) {
            throw new Error(`${label} 的出场人物或对白归属与人物表不一致。`);
        }
    }
    return screenplay;
}
