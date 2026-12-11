import { z } from "zod";
import { pluginJsonSchema, projectDomainDeclarationSchema, type PluginJsonValue } from "../../plugins.js";
import { novelScreenplaySchema } from "./novel-screenplay.js";

export { novelScreenplaySchema, type CanvasNovelScreenplay, type CanvasNovelScene, type CanvasNovelSceneBeat } from "./novel-screenplay.js";

export enum CanvasNodeType {
    Image = "image", Text = "text", Video = "video", Audio = "audio", Group = "group",
}
export type CanvasNodeTypeId = CanvasNodeType | (string & {});
export const WORKFLOW_NODE_TYPE = "chongwu.video-workflow";
export const NOVEL_NODE_TYPES = {
    series: "chongwu.novel-series",
    character: "chongwu.novel-character",
    location: "chongwu.novel-location",
    prop: "chongwu.novel-prop",
    source: "chongwu.novel-source",
    screenplay: "chongwu.novel-screenplay",
    storyboard: "chongwu.novel-storyboard",
    shot: "chongwu.novel-shot",
    images: "chongwu.novel-images",
    videos: "chongwu.novel-videos",
} as const;
export const positionSchema = z.object({ x: z.number().finite(), y: z.number().finite() });
export type Position = z.infer<typeof positionSchema>;
export const nodeStatusSchema = z.enum(["idle", "success", "loading", "error"]);
export type CanvasNodeStatus = z.infer<typeof nodeStatusSchema>;
export const generationModeSchema = z.enum(["text", "image", "video", "audio"]);
export type CanvasGenerationMode = z.infer<typeof generationModeSchema>;
export type CanvasImageGenerationType = "generation" | "edit";
export const nodeImageSchema = z.object({
    id: z.string(), status: nodeStatusSchema, errorDetails: z.string().optional(), content: z.string(),
    storageKey: z.string().optional(), naturalWidth: z.number(), naturalHeight: z.number(), bytes: z.number(), mimeType: z.string(),
});
export type CanvasNodeImage = z.infer<typeof nodeImageSchema>;
export const nodeTextSchema = z.object({ id: z.string(), status: nodeStatusSchema, errorDetails: z.string().optional(), content: z.string() });
export type CanvasNodeText = z.infer<typeof nodeTextSchema>;
const mediaKindSchema = z.enum(["image", "video", "audio"]);
export const canvasMediaReferenceSchema = z.union([
    z.object({ kind: mediaKindSchema, storageKey: z.string().min(1) }).strict(),
    z.object({ kind: mediaKindSchema, url: z.string().min(1) }).strict(),
]);
export type CanvasMediaReference = z.infer<typeof canvasMediaReferenceSchema>;
export const webVideoTaskSchema = z.object({
    projectId: z.string().min(1), nodeId: z.string().min(1), sourceId: z.string().min(1), runId: z.string().min(1), id: z.string().min(1),
    model: z.string().refine((value) => {
        const separator = value.indexOf("::");
        return separator > 0 && separator + 2 < value.length;
    }),
    scriptId: z.string().min(1), script: z.string().min(1), paused: z.boolean(),
}).strict();
export type CanvasWebVideoTask = z.infer<typeof webVideoTaskSchema>;
export function sameCanvasVideoRun(a: CanvasWebVideoTask, b: CanvasWebVideoTask) {
    return a.projectId === b.projectId && a.nodeId === b.nodeId && a.sourceId === b.sourceId && a.runId === b.runId &&
        a.id === b.id && a.model === b.model && a.scriptId === b.scriptId && a.script === b.script;
}
export function isWebVideoTaskOwner(projectId: string, node: { readonly id: string; readonly type: string }, binding: CanvasWebVideoTask): boolean {
    return node.type === CanvasNodeType.Video && binding.nodeId === node.id && binding.projectId === projectId;
}
const videoWorkflowMode = z.enum(["replica", "tail"]);
const videoWorkflowChannel = z.enum(["muse", "old", "new", "custom"]);
const videoWorkflowSeconds = z.number().int().min(4).max(10);
const videoWorkflowRequest = z.object({
    projectId: z.string().min(1),
    workflowNodeId: z.string().min(1),
    sourceNodeId: z.string().min(1),
    mediaId: z.string().min(1),
    mode: videoWorkflowMode,
    channel: videoWorkflowChannel,
    seconds: videoWorkflowSeconds,
    prompts: z.array(z.string()).min(1).max(61),
    precise: z.boolean().optional(),
});
export const videoWorkflowSchema = z.object({
    mode: videoWorkflowMode,
    sourceNodeId: z.string().min(1),
    channel: z.union([videoWorkflowChannel, z.literal("auto")]).optional(),
    seconds: videoWorkflowSeconds.optional(),
    prompts: z.array(z.string()).min(1).max(61).optional(),
    precise: z.boolean().optional(),
    request: videoWorkflowRequest.optional(),
    delivered: z.array(z.string()).optional(),
});
export type CanvasVideoWorkflow = z.infer<typeof videoWorkflowSchema>;
export const novelSeriesSchema = z.object({
    style: z.string(),
    imageModel: z.string().optional(),
    aspectRatio: z.enum(["1:1", "2:3", "3:2", "4:3", "3:4", "16:9", "9:16", "21:9", "9:21"]),
    imageResolution: z.enum(["1k", "2k", "4k", "auto"]),
});
export type CanvasNovelSeries = z.infer<typeof novelSeriesSchema>;
export const novelCharacterSchema = z.object({
    name: z.string(),
    aliases: z.array(z.string()),
    identity: z.string(),
    wardrobe: z.string(),
});
export type CanvasNovelCharacter = z.infer<typeof novelCharacterSchema>;
export const novelDesignSchema = z.object({
    name: z.string(),
    aliases: z.array(z.string()),
    description: z.string(),
    continuity: z.string(),
});
export type CanvasNovelDesign = z.infer<typeof novelDesignSchema>;
const novelDesignSelectionSchema = z.object({
    locationId: z.string().min(1).nullable().optional(),
    propIds: z.array(z.string().min(1)).optional(),
});
export type CanvasNovelDesignSelection = z.infer<typeof novelDesignSelectionSchema>;
export const novelShotProductionSchema = z.object({
    sceneId: z.string(),
    scale: z.string(),
    angle: z.string(),
    movement: z.string(),
    visual: z.string(),
    narration: z.string(),
    dialogue: z.array(z.object({ speaker: z.string(), text: z.string(), delivery: z.string().optional() })),
    sound: z.string(),
    transition: z.string(),
    continuity: z.string(),
    characters: z.array(z.string().min(1)).optional(),
    ...novelDesignSelectionSchema.shape,
});
export type CanvasNovelShotProduction = z.infer<typeof novelShotProductionSchema>;
export const novelShotSchema = z.object({
    title: z.string(),
    imagePrompt: z.string(),
    videoPrompt: z.string(),
    seconds: z.number().int().min(4).max(10),
    production: novelShotProductionSchema.optional(),
});
export type CanvasNovelShot = z.infer<typeof novelShotSchema>;
export const nodeMetadataSchema = z.object({
    content: z.string().optional(),
    composerContent: z.string().optional(),
    prompt: z.string().optional(),
    status: nodeStatusSchema.optional(),
    errorDetails: z.string().optional(),
    fontSize: z.number().optional(),
    generationType: z.enum(["generation", "edit"]).optional(),
    model: z.string().optional(),
    reasoningEffort: z.enum(["auto", "low", "medium", "high", "xhigh"]).optional(),
    size: z.string().optional(),
    quality: z.string().optional(),
    background: z.string().optional(),
    count: z.number().optional(),
    textCount: z.number().optional(),
    texts: z.array(nodeTextSchema).optional(),
    primaryTextId: z.string().optional(),
    seconds: z.string().optional(),
    vquality: z.string().optional(),
    generateAudio: z.string().optional(),
    watermark: z.string().optional(),
    videoMode: z.string().optional(),
    audioVoice: z.string().optional(),
    audioFormat: z.string().optional(),
    audioSpeed: z.string().optional(),
    audioInstructions: z.string().optional(),
    references: z.array(canvasMediaReferenceSchema).optional(),
    attachments: z.array(z.object({ slot: z.string(), storageKey: z.string() })).optional(),
    mediaKind: mediaKindSchema.optional(),
    naturalWidth: z.number().optional(),
    naturalHeight: z.number().optional(),
    freeResize: z.boolean().optional(),
    images: z.array(nodeImageSchema).optional(),
    primaryImageId: z.string().optional(),
    storageKey: z.string().optional(),
    mimeType: z.string().optional(),
    bytes: z.number().optional(),
    durationMs: z.number().optional(),
    tasks: z.array(z.object({ taskId: z.string(), projectId: z.string(), nodeId: z.string(), slotId: z.string().optional(), sourceId: z.string() })).optional(),
    webVideoSubmissionId: z.string().min(1).optional(),
    webVideoTask: webVideoTaskSchema.optional(),
    videoWorkflow: videoWorkflowSchema.optional(),
    novelSeries: novelSeriesSchema.optional(),
    novelCharacter: novelCharacterSchema.optional(),
    novelDesign: novelDesignSchema.optional(),
    novelChapterCast: z.array(z.string().min(1)).optional(),
    novelCastOverrides: z.array(z.string().min(1)).optional(),
    novelDesignOverrides: novelDesignSelectionSchema.optional(),
    novelManagedDesignIds: z.array(z.string().min(1)).optional(),
    novelSeriesMedia: z.object({
        seriesId: z.string().min(1), signature: z.string().min(1),
        managedReferenceIds: z.array(z.string().min(1)), roleIds: z.array(z.string().min(1)),
        designIds: z.array(z.string().min(1)).optional(),
    }).optional(),
    novelInput: z.object({ fileName: z.string().optional(), start: z.number().int().nonnegative(), end: z.number().int().nonnegative() }).optional(),
    novelInstructions: z.string().optional(),
    novelScreenplay: novelScreenplaySchema.optional(),
    novelTextProvider: z.enum(["codex", "channel", "muse"]).optional(),
    novelImageProvider: z.enum(["codex", "channel"]).optional(),
    novelImageModel: z.string().optional(),
    novelVideoModel: z.string().optional(),
    novelPlan: z.object({
        screenplayInstructions: z.string().optional(), storyboardInstructions: z.string().optional(),
        shotCount: z.number().int().min(1).max(12).optional(),
    }).optional(),
    novelShotCard: z.object({ storyboardId: z.string(), index: z.number().int().nonnegative(), shot: novelShotSchema }).optional(),
    novelShotCount: z.number().int().min(1).max(12).optional(),
    novelShots: z.array(novelShotSchema).max(12).optional(),
    novelOrigin: z.object({ stageId: z.string(), key: z.string(), index: z.number().int().nonnegative().optional(), shot: novelShotSchema }).optional(),
    novelSignature: z.string().optional(),
    groupId: z.string().optional(),
    interactive: z.boolean().optional(),
}).passthrough();
export type CanvasNodeMetadata = z.infer<typeof nodeMetadataSchema>;
export type CanvasTaskBinding = NonNullable<CanvasNodeMetadata["tasks"]>[number];

export function isCanvasTaskBinding(projectId: string | undefined, node: { id: string; metadata?: { images?: readonly { id: string }[]; texts?: readonly { id: string }[] } }, binding: CanvasTaskBinding): boolean {
    return binding.projectId === projectId && binding.nodeId === node.id && (binding.slotId === undefined || !!node.metadata?.images?.some((item) => item.id === binding.slotId) || !!node.metadata?.texts?.some((item) => item.id === binding.slotId));
}

export const canvasNodeSchema = z.object({
    id: z.string(), type: z.string(), title: z.string(), position: positionSchema,
    width: z.number().finite().positive(), height: z.number().finite().positive(), metadata: nodeMetadataSchema.optional(),
});
export type CanvasNodeData = z.infer<typeof canvasNodeSchema>;
export const connectionSchema = z.object({ id: z.string(), fromNodeId: z.string(), toNodeId: z.string() });
export type CanvasConnection = z.infer<typeof connectionSchema>;
export const canvasGraphSchema = z.object({ nodes: z.array(canvasNodeSchema), connections: z.array(connectionSchema) });
export type CanvasGraph = z.infer<typeof canvasGraphSchema>;
// 校验 JSON 形状，但保留插件的原始键，包括 JSON 中合法的 __proto__。
export const pluginProjectValueSchema = z.custom<PluginJsonValue>((value) => pluginJsonSchema.safeParse(value).success);
export const pluginProjectResourceSchema = z.object({ slot: z.string().min(1), collection: z.literal("plugin-files"), owner: z.string().min(1), key: z.string().min(1), sha256: z.string().regex(/^[0-9a-f]{64}$/).optional() }).strict();
export type PluginProjectResource = z.infer<typeof pluginProjectResourceSchema>;
export const pluginProjectDomainRecordSchema = z.object({
    owner: z.string().min(1), packageName: z.string().min(1).optional(),
    domain: projectDomainDeclarationSchema.shape.id,
    dataVersion: projectDomainDeclarationSchema.shape.dataVersion,
    value: pluginProjectValueSchema,
    resources: z.array(pluginProjectResourceSchema).refine((resources) => new Set(resources.map((resource) => resource.slot)).size === resources.length, "DUPLICATE_RESOURCE_SLOT"),
}).strict().refine((record) => record.resources.every((resource) => resource.owner === record.owner && (!record.packageName || resource.sha256 !== undefined)), "RESOURCE_OWNER_OR_DIGEST_MISMATCH");
export type PluginProjectDomainRecord = z.infer<typeof pluginProjectDomainRecordSchema>;
const pluginDomainsSchema = z.array(pluginProjectDomainRecordSchema).refine((records) => new Set(records.map(({ owner, domain }) => JSON.stringify([owner, domain]))).size === records.length, "DUPLICATE_PROJECT_DOMAIN");
export const pluginStandaloneWorkSchema = z.object({
    workId: z.string().min(1), owner: z.string().min(1), packageName: z.string().min(1).optional(), title: z.string().min(1), pluginDomains: pluginDomainsSchema,
}).strict();
export type PluginStandaloneWork = z.infer<typeof pluginStandaloneWorkSchema>;
export const canvasDocumentSchema = canvasGraphSchema.extend({
    schemaVersion: z.literal(1), id: z.string(), title: z.string(), createdAt: z.string(), updatedAt: z.string(),
    pluginDomains: pluginDomainsSchema.optional(),
}).passthrough();
export type CanvasDocument = z.infer<typeof canvasDocumentSchema>;
