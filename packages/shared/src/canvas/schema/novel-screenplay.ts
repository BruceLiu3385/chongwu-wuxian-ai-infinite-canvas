import { z } from "zod";

export const novelSceneBeatSchema = z.object({
    kind: z.enum(["action", "dialogue", "voiceover", "sound"]),
    text: z.string(),
    speaker: z.string().optional(),
    delivery: z.string().optional(),
}).strict();

export const novelSceneSchema = z.object({
    sceneNumber: z.number().int().positive(),
    environment: z.enum(["内景", "外景", "内外景"]),
    location: z.string(),
    time: z.string(),
    characters: z.array(z.string()),
    objective: z.string(),
    obstacle: z.string(),
    turn: z.string(),
    beats: z.array(novelSceneBeatSchema),
    continuity: z.string(),
}).strict();

export const novelScreenplaySchema = z.object({
    title: z.string(),
    logline: z.string(),
    characters: z.array(z.object({ name: z.string(), role: z.string(), continuity: z.string() }).strict()),
    scenes: z.array(novelSceneSchema),
}).strict();

export type CanvasNovelSceneBeat = z.infer<typeof novelSceneBeatSchema>;
export type CanvasNovelScene = z.infer<typeof novelSceneSchema>;
export type CanvasNovelScreenplay = z.infer<typeof novelScreenplaySchema>;
