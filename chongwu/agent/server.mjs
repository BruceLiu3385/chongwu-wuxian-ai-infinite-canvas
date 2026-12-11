import { randomBytes, randomUUID } from "node:crypto";
import { availableEngines, checkedEngine, engineStatuses } from "./cli.mjs";
import { launchAgent, mcpPath } from "./launch.mjs";
import { launchNovelImage, NovelImageError, parseNovelImagePrompt } from "./novel-image.mjs";
import { launchNovelText, NovelTextError, parseNovelTextRequest } from "./novel-text.mjs";
import { validScope, validateToolCall } from "./tools.mjs";

const prefix = "/cw/agent/";
const sessions = new Map();
const grants = new Map();
const sessionTtl = 5 * 60_000;
const terminalTtl = 10 * 60_000;
const toolTimeout = 40_000;
const novelTextTimeout = 180_000;
let novelTextRuns = 0;
let novelImageRun = false;

class AgentError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function send(res, status, body) {
  if (res.destroyed) return;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function loopbackOrigin(req) {
  const host = req.headers.host;
  const remote = req.socket.remoteAddress;
  if (!/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(host ?? "")
    || !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remote)) {
    throw new AgentError(403, "画布助手仅接受本机连接。");
  }
  return `http://${host}`;
}

async function readJson(req) {
  if (!/^application\/json(?:\s*;.*)?$/i.test(req.headers["content-type"] ?? "")) {
    throw new AgentError(415, "需要 JSON 请求。");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 768 * 1024) throw new AgentError(413, "画布请求过大。");
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body === null || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw new AgentError(400, "无效的画布请求。");
  }
}

function emit(session, event) {
  session.events.push(event);
  session.wake?.();
}

function stopPending(session, token, reason) {
  for (const [id, pending] of session.pending) {
    if (token && token !== pending.token) continue;
    session.pending.delete(id);
    pending.reject(new AgentError(409, reason));
  }
  session.events = session.events.filter((event) => event.type !== "tool" || session.pending.has(event.id));
}

function revoke(token, reason) {
  const grant = grants.get(token);
  if (!grant) return;
  grants.delete(token);
  const session = sessions.get(grant.sessionId);
  if (session) stopPending(session, token, reason);
}

function close(session) {
  session.run?.controller.abort();
  for (const [token, grant] of grants) {
    if (grant.sessionId === session.id) revoke(token, "原画布页面已断开。");
  }
  sessions.delete(session.id);
  session.wake?.();
}

function expire() {
  const now = Date.now();
  for (const [token, grant] of grants) {
    if (grant.expires < now) revoke(token, "画布授权已过期。");
  }
  for (const session of sessions.values()) {
    if (session.lastSeen + sessionTtl < now) close(session);
  }
}

function createGrant(session, scope, videoChannel) {
  if (!validScope(scope)) throw new AgentError(400, "无效的画布授权范围。");
  if (videoChannel !== undefined && (scope !== "generate" || !["muse", "custom"].includes(videoChannel))) {
    throw new AgentError(400, "视频工作流线路需要提交生成权限。");
  }
  const token = randomBytes(32).toString("base64url");
  grants.set(token, { sessionId: session.id, scope, videoChannel, expires: Date.now() + terminalTtl });
  return token;
}

function getSession(body, origin) {
  const session = sessions.get(body.sessionId);
  if (!session || session.origin !== origin) throw new AgentError(404, "当前画布助手已断开，请重新打开。");
  session.lastSeen = Date.now();
  return session;
}

function waitForEvents(session) {
  if (session.events.length || session.wake) return Promise.resolve();
  return new Promise((resolve) => {
    const waiter = () => {
      clearTimeout(timer);
      session.wake = null;
      resolve();
    };
    const timer = setTimeout(waiter, 12_000);
    session.wake = waiter;
  });
}

function requestCanvas(session, token, tool, args, response) {
  if (response.destroyed) throw new AgentError(409, "MCP 客户端已停止等待。");
  if (session.pending.size >= 8) throw new AgentError(429, "画布已有过多操作在等待，请稍后重试。");
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const clear = () => {
      clearTimeout(timer);
      response.off("close", disconnected);
    };
    const cancel = (status, message) => {
      clear();
      session.pending.delete(id);
      session.events = session.events.filter((event) => event.id !== id);
      reject(new AgentError(status, message));
    };
    const disconnected = () => cancel(409, "MCP 客户端已停止等待。");
    const timer = setTimeout(() => cancel(504, "当前画布没有及时响应。请检查该画布页面是否仍然打开。"), toolTimeout);
    response.once("close", disconnected);
    session.pending.set(id, {
      token,
      resolve(result) { clear(); resolve(result); },
      reject(error) { clear(); reject(error); },
    });
    emit(session, { type: "tool", id, tool, args });
  });
}

async function startRun(session, body, origin) {
  if (session.run) throw new AgentError(409, "当前画布已有会话正在运行。");
  if (!["codex", "claude"].includes(body.engine) || typeof body.prompt !== "string"
    || !body.prompt.trim() || body.prompt.length > 14_000) {
    throw new AgentError(400, "请选择命令行并输入不超过 14000 字的请求。");
  }
  const reference = body.creativeReference;
  if (reference !== undefined && (!reference || typeof reference.name !== "string" || typeof reference.body !== "string")) {
    throw new AgentError(400, "所选创作参考格式无效。");
  }
  const { status, executable, store } = await checkedEngine(body.engine);
  if (!executable) {
    const messages = {
      not_installed: "找不到所选命令行工具，请安装后重新检查。",
      login_required: "请先在本机终端运行 codex login，完成登录后重新检查。",
      external_auth: "联合身份请从已配置的外部终端连接 MCP。",
      unavailable: "无法检查 Codex 登录，请在本机终端运行 codex login status 检查安装和配置。",
    };
    throw new AgentError(503, messages[status.state] ?? "本机命令行不可用。");
  }
  if (sessions.get(session.id) !== session) throw new AgentError(404, "当前画布助手已断开，请重新打开。");
  if (session.run) throw new AgentError(409, "当前画布已有会话正在运行。");
  const token = createGrant(session, body.scope, body.videoChannel);
  session.artifacts.clear();
  const controller = new AbortController();
  const timeLimit = setTimeout(() => controller.abort(), terminalTtl);
  timeLimit.unref();
  const run = { controller, token };
  session.run = run;
  const complete = (message) => {
    clearTimeout(timeLimit);
    session.run = null;
    revoke(token, "命令行会话已结束。");
    if (sessions.get(session.id) === session) emit(session, { type: "done", message });
  };

  try {
    launchAgent(body.engine, {
      executable, store, prompt: body.prompt, url: origin, token, scope: body.scope, signal: controller.signal,
      creativeReference: reference && { name: reference.name, body: reference.body },
      captureImages: body.captureImages === true && body.engine === "codex" && body.scope === "generate",
      onMessage: (text) => emit(session, { type: "message", text }),
      onImages: (images) => {
        const files = images.map((image) => {
          const id = randomUUID();
          session.artifacts.set(id, image);
          return { id, type: image.type, name: image.name };
        });
        emit(session, { type: "artifacts", files });
      },
    }).then(
      () => complete(null),
      () => complete(controller.signal.aborted ? "已停止当前会话。" : "命令行会话未完成。请检查命令行登录和额度。"),
    );
  } catch (error) {
    complete(null);
    throw new AgentError(503, error.message);
  }
}

async function runNovelText(res, body) {
  if (res.destroyed) return;
  let input;
  try { input = parseNovelTextRequest(body); }
  catch (error) {
    if (error instanceof NovelTextError) throw new AgentError(400, error.message);
    throw error;
  }
  if (novelTextRuns >= 2) throw new AgentError(429, "已有 Codex 文字任务在运行，请稍后重试。");
  const controller = new AbortController();
  const disconnect = () => controller.abort();
  res.once("close", disconnect);
  const deadline = AbortSignal.timeout(novelTextTimeout);
  const signal = AbortSignal.any([controller.signal, deadline]);
  novelTextRuns++;
  try {
    const { status, executable, store } = await checkedEngine("codex");
    signal.throwIfAborted();
    if (!executable) {
      if (status.state === "not_installed") throw new AgentError(503, "未找到本机 Codex CLI，请安装并登录后重试。");
      if (status.state === "login_required") throw new AgentError(503, "请先在本机终端运行 codex login，再重试文字阶段。");
      throw new AgentError(503, "本机 Codex 登录暂不可用。请在终端运行 codex login status 检查。");
    }
    const text = await launchNovelText({ executable, store, input, signal });
    signal.throwIfAborted();
    send(res, 200, { text });
  } catch (error) {
    if (controller.signal.aborted) return;
    if (deadline.aborted) throw new AgentError(504, "Codex 没有及时返回文字，请缩小选段后重试。");
    if (error instanceof NovelTextError) throw new AgentError(502, error.message);
    throw error;
  } finally {
    res.off("close", disconnect);
    novelTextRuns--;
  }
}

async function runNovelImage(res, body) {
  if (res.destroyed) return;
  let prompt;
  try { prompt = parseNovelImagePrompt(body); }
  catch (error) {
    if (error instanceof NovelImageError) throw new AgentError(400, error.message);
    throw error;
  }
  if (novelImageRun) throw new AgentError(429, "已有 Codex 分镜生图正在运行，请等这张图完成。");
  const controller = new AbortController();
  const disconnect = () => controller.abort();
  res.once("close", disconnect);
  const deadline = AbortSignal.timeout(300_000);
  const signal = AbortSignal.any([controller.signal, deadline]);
  novelImageRun = true;
  try {
    const { status, executable, store } = await checkedEngine("codex");
    signal.throwIfAborted();
    if (!executable || status.method !== "chatgpt") {
      throw new AgentError(503, "Codex 内置生图需要已登录的 ChatGPT 账号。请在本机终端运行 codex login 后重试。");
    }
    const image = await launchNovelImage({ executable, store, prompt, signal });
    signal.throwIfAborted();
    res.writeHead(200, { "Content-Type": image.type, "Content-Length": image.data.length, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    res.end(image.data);
  } catch (error) {
    if (controller.signal.aborted) return;
    if (deadline.aborted) throw new AgentError(504, "Codex 生图未及时完成。请检查账号和网络，再决定是否重试。");
    if (error instanceof NovelImageError) throw new AgentError(502, error.message);
    throw error;
  } finally {
    res.off("close", disconnect);
    novelImageRun = false;
  }
}

async function dispatch(req, res, route) {
  const origin = loopbackOrigin(req);
  if (route === "status") {
    if (req.method !== "GET") throw new AgentError(405, "登录状态接口仅接受 GET。");
    if ((req.headers.origin && req.headers.origin !== origin) || req.headers["sec-fetch-site"] === "cross-site") {
      throw new AgentError(403, "请从同一地址检查命令行登录状态。");
    }
    send(res, 200, { engines: await engineStatuses() });
    return;
  }
  if (req.method !== "POST") throw new AgentError(405, "画布助手接口仅接受 POST。");
  expire();

  if (route === "tool") {
    const match = /^Bearer ([\w-]{43})$/i.exec(req.headers.authorization ?? "");
    const token = match?.[1];
    const grant = grants.get(token);
    if (req.headers.origin || !grant) throw new AgentError(403, "缺少有效的本机 MCP 授权。");
    const session = sessions.get(grant.sessionId);
    if (!session || session.origin !== origin) throw new AgentError(404, "目标画布已经关闭。");
    const body = await readJson(req);
    let args = body.args ?? {};
    try { validateToolCall(grant.scope, body.name, args); }
    catch (error) { throw new AgentError(400, error.message); }
    if (grant.videoChannel && ["video_replica", "video_tail_continue"].includes(body.name)) {
      if (args.channel !== undefined && args.channel !== grant.videoChannel) {
        throw new AgentError(403, `当前会话授权的视频线路为 ${grant.videoChannel}，请使用该线路或省略 channel。`);
      }
      args = { ...args, channel: grant.videoChannel };
    }
    send(res, 200, { result: await requestCanvas(session, token, body.name, args, res) });
    return;
  }

  if (req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site") {
    throw new AgentError(403, "请从同一地址打开画布助手。");
  }
  const body = await readJson(req);
  if (route === "novel-text") {
    await runNovelText(res, body);
    return;
  }
  if (route === "novel-image") {
    await runNovelImage(res, body);
    return;
  }
  if (route === "open") {
    if (typeof body.projectId !== "string" || !body.projectId || body.projectId.length > 128) throw new AgentError(400, "需要当前画布项目。");
    if (sessions.size >= 32) throw new AgentError(429, "已打开太多画布助手。");
    const id = randomUUID();
    sessions.set(id, { id, origin, lastSeen: Date.now(), pending: new Map(), artifacts: new Map(), events: [], terminalToken: null, run: null, wake: null });
    send(res, 200, { sessionId: id, engines: availableEngines() });
    return;
  }

  const session = getSession(body, origin);
  switch (route) {
    case "events":
      await waitForEvents(session);
      send(res, 200, { events: session.events.splice(0), running: Boolean(session.run) });
      break;
    case "claim":
      send(res, 200, { active: session.pending.has(body.id) });
      break;
    case "artifact": {
      const image = session.artifacts.get(body.id);
      if (!image) throw new AgentError(404, "这个图片结果已经过期。");
      res.writeHead(200, { "Content-Type": image.type, "Content-Length": image.data.length, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      res.end(image.data);
      break;
    }
    case "artifacts-ack":
      if (Array.isArray(body.ids)) body.ids.forEach((id) => session.artifacts.delete(id));
      send(res, 200, { ok: true });
      break;
    case "result": {
      const pending = session.pending.get(body.id);
      if (!pending) throw new AgentError(409, "画布操作已撤销或过期。");
      session.pending.delete(body.id);
      if (typeof body.error === "string") pending.reject(new AgentError(422, body.error.slice(0, 800)));
      else pending.resolve(body.result ?? null);
      send(res, 200, { ok: true });
      break;
    }
    case "grant": {
      const token = createGrant(session, body.scope, body.videoChannel);
      revoke(session.terminalToken, "终端画布授权已更新。");
      session.terminalToken = token;
      const config = {
        command: process.execPath, args: [mcpPath],
        env: { CW_AGENT_URL: origin, CW_AGENT_TOKEN: token, CW_AGENT_SCOPE: body.scope },
      };
      send(res, 200, { config, minutes: terminalTtl / 60_000 });
      break;
    }
    case "start":
      await startRun(session, body, origin);
      send(res, 202, { ok: true });
      break;
    case "stop":
      if (session.run) {
        revoke(session.run.token, "已停止当前会话。");
        session.run.controller.abort();
      }
      send(res, 200, { ok: true });
      break;
    case "close":
      close(session);
      send(res, 200, { ok: true });
      break;
    default:
      throw new AgentError(404, "画布助手接口不存在。");
  }
}

export async function handleAgent(req, res, path) {
  if (!path.startsWith(prefix)) return false;
  try {
    await dispatch(req, res, path.slice(prefix.length));
  } catch (error) {
    send(res, error instanceof AgentError ? error.status : 500, {
      error: error instanceof AgentError ? error.message : "本机画布助手遇到错误。",
    });
  }
  return true;
}
