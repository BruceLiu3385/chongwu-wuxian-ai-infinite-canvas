import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { createArtifactWorkspace, removeArtifactWorkspace } from "./artifacts.mjs";
import { isolatedCodexArgs, isolatedCodexEnvironment } from "./cli.mjs";
import { novelInstructionsLimit, novelShotLimit, novelTextLimit } from "./tools.mjs";
import { readStoryboardResult } from "./novel-storyboard-spec.mjs";
import { novelWritingRequest, readNovelCharacterResult } from "./novel-writing-spec.mjs";

const maxReplyChars = 60_000;
const maxTranscriptBytes = 4 * 1024 * 1024;
const allowedItems = new Set(["agent_message", "reasoning", "todo_list", "error"]);

export class NovelTextError extends Error {}

const seriesFields = new Set(["title", "style", "aspectRatio", "characters", "locations", "props"]);
const characterFields = new Set(["id", "name", "aliases", "identity", "wardrobe"]);
const designFields = new Set(["id", "name", "aliases", "description", "continuity"]);

function isNamedProfile(profile, fields) {
  return profile && typeof profile === "object" && Object.keys(profile).every(key => fields.has(key)) &&
    typeof profile.id === "string" && profile.id.trim() && typeof profile.name === "string" && profile.name.trim() &&
    Array.isArray(profile.aliases) && profile.aliases.every(alias => typeof alias === "string");
}

function isDesignCatalog(catalog) {
  return catalog === undefined || Array.isArray(catalog) && catalog.every(profile =>
    isNamedProfile(profile, designFields) && typeof profile.description === "string" &&
    (profile.continuity === undefined || typeof profile.continuity === "string"));
}

function isSeriesContext(series) {
  return series && typeof series === "object" && Object.keys(series).every(key => seriesFields.has(key)) &&
    typeof series.title === "string" && typeof series.style === "string" && typeof series.aspectRatio === "string" &&
    Array.isArray(series.characters) && series.characters.every(character =>
      isNamedProfile(character, characterFields) && typeof character.identity === "string" && typeof character.wardrobe === "string") &&
    isDesignCatalog(series.locations) && isDesignCatalog(series.props);
}

export function parseNovelTextRequest(body) {
  const { stage, source, instructions, shotCount, series } = body;
  const fields = new Set(["stage", "source", "instructions", "shotCount", "series"]);
  if (Object.keys(body).some(field => !fields.has(field)) || !["characters", "screenplay", "storyboard"].includes(stage) ||
      typeof source !== "string" || !source.trim() || source.length > novelTextLimit ||
      instructions !== undefined && (typeof instructions !== "string" || instructions.length > novelInstructionsLimit) ||
      shotCount !== undefined && (stage !== "storyboard" || !Number.isInteger(shotCount) || shotCount < 1 || shotCount > novelShotLimit)) {
    throw new NovelTextError("请选择角色梳理、剧本或分镜阶段，提供不超过 24000 字符的文本和不超过 2000 字符的要求。分镜可设置 1 到 12 个镜头。");
  }
  if (series !== undefined && !isSeriesContext(series)) throw new NovelTextError("系列设定或角色、场景、道具档案格式不完整。");
  return { stage, source, instructions, shotCount, series };
}

function buildPrompt(input) {
  const { system, text } = novelWritingRequest(input);
  return `${system}\n${text}`;
}

function cleanReply(value, { stage, shotCount }) {
  const text = value.trim();
  if (!text || text.length > (stage === "screenplay" ? novelTextLimit : maxReplyChars)) {
    throw new NovelTextError("Codex 的文字结果为空或过长，请缩小选段后重试。");
  }
  if (stage === "screenplay") return text;
  try { return JSON.stringify(stage === "characters" ? readNovelCharacterResult(text) : readStoryboardResult(text, shotCount)); }
  catch (error) {
    const message = error instanceof SyntaxError
      ? `Codex 没有返回可读取的${stage === "characters" ? "章节角色" : "分镜"} JSON 数组。` : error.message;
    throw new NovelTextError(message);
  }
}

export async function launchNovelText({ executable, store, input, signal }) {
  signal.throwIfAborted();
  const [command, prefix] = executable;
  const workspace = createArtifactWorkspace();
  const stop = new AbortController();
  const runSignal = AbortSignal.any([signal, stop.signal]);
  const env = isolatedCodexEnvironment();
  const args = isolatedCodexArgs(store);
  try {
    runSignal.throwIfAborted();
    const child = spawn(command, [...prefix, ...args], {
      cwd: workspace.path, env, signal: runSignal, stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    });
    const output = createInterface({ input: child.stdout });
    let final = "";
    let failure;
    let bytes = 0;
    const fail = message => { if (!failure) { failure = new NovelTextError(message); stop.abort(); } };
    child.stdout.on("data", chunk => {
      bytes += chunk.length;
      if (bytes > maxTranscriptBytes) fail("Codex 的文字结果超过限制，请缩小选段后重试。");
    });
    output.on("line", line => {
      if (failure) return;
      let event;
      try { event = JSON.parse(line); } catch { return; }
      const { type, item } = event ?? {};
      if ((type === "item.started" || type === "item.completed") && item?.type && !allowedItems.has(item.type)) {
        fail("Codex 尝试调用本阶段未授权的工具，文字生成已停止。");
      } else if (type === "item.completed" && item?.type === "agent_message" && typeof item.text === "string") {
        final = item.text;
      }
    });
    await new Promise((resolve, reject) => {
      child.once("error", error => {
        if (!runSignal.aborted) failure = new NovelTextError("无法启动本机 Codex。请检查终端登录及 CLI 版本。", { cause: error });
      });
      child.once("close", code => {
        if (failure) reject(failure);
        else if (signal.aborted) reject(signal.reason);
        else if (code !== 0) reject(new NovelTextError("Codex 未完成文字生成。请检查终端登录、CLI 版本和可用额度。"));
        else resolve();
      });
      child.stdin.on("error", () => {});
      child.stdin.end(buildPrompt(input));
    });
    return cleanReply(final, input);
  } finally {
    await removeArtifactWorkspace(workspace).catch(() => {});
  }
}
