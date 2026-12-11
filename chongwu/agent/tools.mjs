export const novelTextLimit = 24_000;
export const novelInstructionsLimit = 2_000;
export const novelShotLimit = 12;

const text = { type: "string", minLength: 1, maxLength: 10_000 };
const novelText = { type: "string", minLength: 1, maxLength: novelTextLimit };
const novelInstructions = { type: "string", minLength: 0, maxLength: novelInstructionsLimit };
const id = { type: "string", minLength: 1, maxLength: 128 };
const title = { type: "string", minLength: 1, maxLength: 160 };
const ids = { type: "array", maxItems: 40, items: id };
const coordinates = { type: "number", minimum: -100_000, maximum: 100_000 };
const mediaMode = { enum: ["text", "image", "video", "audio"] };
const segmentSeconds = { type: "integer", minimum: 4, maximum: 10 };
const channel = { enum: ["muse", "custom"] };

function input(properties, required = []) {
  return { type: "object", properties, required, additionalProperties: false };
}

const tools = [
  {
    name: "canvas_get_state",
    description: "Read the open canvas and any novel workflow status. Returns node and edge summaries with IDs. Give nodeIds to read specific nodes in detail, including novel shot cards.",
    inputSchema: input({ nodeIds: ids }),
    scope: "read",
  },
  {
    name: "canvas_get_selection",
    description: "Read the current selection on the open canvas.",
    inputSchema: input({}),
    scope: "read",
  },
  {
    name: "canvas_list_models",
    description: "Read the configured models for this canvas. Use these model IDs when preparing generation.",
    inputSchema: input({ capability: mediaMode }),
    scope: "read",
  },
  {
    name: "generation_get_status",
    description: "Read generation progress for the given canvas node IDs. Inspect results before reporting a generation as complete.",
    inputSchema: input({ nodeIds: ids }, ["nodeIds"]),
    scope: "read",
  },
  {
    name: "canvas_create_node",
    description: "Add a visible node to the open canvas for general notes, outlines, or prompts. For a professional screenplay or storyboard use canvas_create_novel_flow. Image, video, and audio nodes are empty until media is added or generated.",
    inputSchema: input({ nodeType: { enum: ["text", "image", "video", "audio"] }, title, text, x: coordinates, y: coordinates }, ["nodeType"]),
    scope: "edit",
  },
  {
    name: "canvas_update_node",
    description: "Update a node's title, text, or position. Pass the node ID from canvas_get_state or canvas_create_node.",
    inputSchema: input({ nodeId: id, title, text, x: coordinates, y: coordinates }, ["nodeId"]),
    scope: "edit",
  },
  {
    name: "canvas_connect_nodes",
    description: "Connect two existing nodes on the open canvas, from the upstream node to the downstream node.",
    inputSchema: input({ fromNodeId: id, toNodeId: id }, ["fromNodeId", "toNodeId"]),
    scope: "edit",
  },
  {
    name: "canvas_plan_generation",
    description: "Create a text, image, video or audio generation workflow on the canvas without submitting it. Reference existing canvas nodes by ID. For video, the seconds value is a string such as '5'.",
    inputSchema: input({ mode: mediaMode, prompt: text, title, model: id, referenceNodeIds: ids, seconds: id, size: id, vquality: id }, ["mode", "prompt"]),
    scope: "edit",
  },
  {
    name: "canvas_run_generation",
    description: "Run one existing node. Image uses the configured image model and video uses the local Muse account. This can use credits. An accepted image/video plan is queued in the canvas; use generation_get_status to distinguish queued, running, completed or blocked. For multiple linked image/video nodes use canvas_run_generation_batch.",
    inputSchema: input({ nodeId: id, prompt: text, mode: mediaMode }, ["nodeId"]),
    scope: "generate",
  },
  {
    name: "canvas_run_generation_batch",
    description: "Queue the explicitly requested existing image and video nodes on the open canvas. The canvas generates upstream images before dependent videos, preserves results and existing jobs, and blocks videos whose required references are missing. This can use the configured image channel and Muse video credits. Pass all intended node IDs in one call and use generation_get_status for actual outcomes. Acceptance means queued locally.",
    inputSchema: input({ nodeIds: { ...ids, minItems: 1 } }, ["nodeIds"]),
    scope: "generate",
  },
  {
    name: "canvas_create_novel_flow",
    description: "Prepare a professional screenplay and storyboard workflow. Give one of: authorized novel text, sourceNodeId for an existing novel source or general text, or screenplayNodeId for an existing screenplay or its general text. References reuse a professional node or copy the text to a new connected node. Preserves all existing nodes, edges, and media. Returns sourceNodeId or screenplayNodeId. This edit calls no models.",
    inputSchema: input({ text: novelText, sourceNodeId: id, screenplayNodeId: id, textProvider: { enum: ["channel", "muse", "codex"] }, title, screenplayInstructions: novelInstructions, storyboardInstructions: novelInstructions, shotCount: { type: "integer", minimum: 1, maximum: novelShotLimit }, expanded: { type: "boolean" }, x: coordinates, y: coordinates }),
    scope: "edit",
  },
  {
    name: "canvas_run_novel_stage",
    description: "Run a novel workflow only when explicitly requested. 'node' with a novel source generates its screenplay. 'storyboard' with a professional screenplay or storyboard node generates the structured storyboard without rewriting the screenplay. 'text' with a novel source generates professional screenplay and storyboard. Use 'all' only when the user explicitly requests generation through video. Can consume model credits. Check canvas_get_state for actual workflow status after acceptance.",
    inputSchema: input({ nodeId: id, stage: { enum: ["node", "storyboard", "text", "all"] } }, ["nodeId", "stage"]),
    scope: "generate",
  },
  {
    name: "canvas_run_novel_shot",
    description: "Run one novel shot card when explicitly requested. Pass the shot card's nodeId and kind 'image' for a storyboard image or 'video' to make a clip using the existing shot image. Can consume model credits. Check canvas_get_state for progress after acceptance.",
    inputSchema: input({ nodeId: id, kind: { enum: ["image", "video"] } }, ["nodeId", "kind"]),
    scope: "generate",
  },
  {
    name: "video_job_status",
    description: "Read the persisted local video workflow status and ordered output files for a job ID returned by a video tool.",
    inputSchema: input({ jobId: id }, ["jobId"]),
    scope: "read",
  },
  {
    name: "video_split",
    description: "Split a video node into clips with local FFmpeg. No model is called. Use video_job_status to check for clip outputs.",
    inputSchema: input({ nodeId: id, segmentSeconds, precise: { type: "boolean" } }, ["nodeId"]),
    scope: "edit",
  },
  {
    name: "video_replica",
    description: "Split an existing video and generate a replica of each clip using the selected video channel. This submits billable generation. Use only when explicitly requested.",
    inputSchema: input({ nodeId: id, prompt: text, segmentSeconds, precise: { type: "boolean" }, channel }, ["nodeId", "prompt"]),
    scope: "generate",
  },
  {
    name: "video_tail_continue",
    description: "Continue a video from its final frame. Each prompt produces one clip in order, and each next clip starts from the preceding clip's final frame. This submits billable generation.",
    inputSchema: input({ nodeId: id, prompts: { type: "array", minItems: 1, maxItems: 10, items: text }, referenceNodeIds: { ...ids, maxItems: 4 }, seconds: segmentSeconds, channel }, ["nodeId", "prompts"]),
    scope: "generate",
  },
  {
    name: "video_export",
    description: "Merge the specified video nodes into a downloadable MP4 in the given order, using local FFmpeg. Check the returned job ID with video_job_status.",
    inputSchema: input({ nodeIds: { ...ids, minItems: 1, maxItems: 60 } }, ["nodeIds"]),
    scope: "edit",
  },
  {
    name: "video_import_outputs",
    description: "Import completed video job outputs into the current canvas as actual video nodes. Pass mediaIds to import just selected results; otherwise all available outputs are imported in order.",
    inputSchema: input({ jobId: id, mediaIds: { ...ids, maxItems: 60 } }, ["jobId"]),
    scope: "edit",
  },
];

const permissionLevel = { read: 0, edit: 1, generate: 2 };

export function validScope(scope) {
  return Object.hasOwn(permissionLevel, scope);
}

export function toolsForScope(scope) {
  return tools.filter((tool) => permissionLevel[tool.scope] <= permissionLevel[scope])
    .map(({ scope: toolScope, ...tool }) => ({
      ...tool,
      annotations: { readOnlyHint: toolScope === "read", destructiveHint: false, openWorldHint: toolScope === "generate" },
    }));
}

function valid(value, schema) {
  if (schema.enum) return schema.enum.includes(value);
  if (schema.type === "string") return typeof value === "string" && value.length >= schema.minLength && value.length <= schema.maxLength;
  if (schema.type === "number" || schema.type === "integer") {
    return Number.isFinite(value) && value >= schema.minimum && value <= schema.maximum && (schema.type !== "integer" || Number.isInteger(value));
  }
  if (schema.type === "boolean") return typeof value === "boolean";
  if (schema.type === "array") return Array.isArray(value) && value.length >= (schema.minItems ?? 0) && value.length <= schema.maxItems && value.every((item) => valid(item, schema.items));
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && schema.required.every((key) => Object.hasOwn(value, key))
    && Object.entries(value).every(([key, item]) => Object.hasOwn(schema.properties, key) && valid(item, schema.properties[key]));
}

export function validateToolCall(scope, name, args) {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool || permissionLevel[tool.scope] > permissionLevel[scope]) throw new Error("当前授权不包含该画布工具。");
  if (!valid(args, tool.inputSchema)) throw new Error("画布工具参数不符合定义。");
}
