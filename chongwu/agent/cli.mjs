import { execFile } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const workDirectory = dirname(fileURLToPath(import.meta.url));
const engines = ["codex", "claude"];
const windows = process.platform === "win32";
const isolatedEnvNames = new Set([
  "APPDATA", "CODEX_HOME", "COMSPEC", "HOME", "HOMEDRIVE", "HOMEPATH", "LANG", "LC_ALL", "LC_CTYPE", "LOCALAPPDATA",
  "LOGNAME", "PATH", "PATHEXT", "PROGRAMDATA", "PROGRAMFILES", "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR",
  "USER", "USERNAME", "USERPROFILE", "WINDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR",
]);

function candidates(engine) {
  const directories = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  const native = directories.map((directory) => [join(directory, windows ? `${engine}.exe` : engine), []]);
  if (!windows) return native.filter(([command]) => existsSync(command));
  const npm = directories.map((directory) => {
    const modules = join(directory, "node_modules");
    return engine === "codex"
      ? [process.execPath, [join(modules, "@openai", "codex", "bin", "codex.js")]]
      : [join(modules, "@anthropic-ai", "claude-code", "bin", "claude.exe"), []];
  });
  if (engine === "codex" && process.env.LOCALAPPDATA) {
    const bin = join(process.env.LOCALAPPDATA, "OpenAI", "Codex", "bin");
    try {
      const installed = readdirSync(bin, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && /^[a-f0-9]+$/i.test(entry.name))
        .map((entry) => join(bin, entry.name, "codex.exe"))
        .map((binary) => ({ binary, changed: statSync(binary, { throwIfNoEntry: false })?.mtimeMs }))
        .filter(({ changed }) => changed !== undefined)
        .sort((a, b) => b.changed - a.changed);
      native.push(...installed.map(({ binary }) => [binary, []]));
    } catch { /* A standalone installation need not have the desktop app. */ }
  }
  const paths = new Set();
  return [...native, ...npm].filter(([command, args]) => {
    const path = args[0] ?? command;
    return existsSync(path) && !paths.has(path.toLowerCase()) && paths.add(path.toLowerCase());
  });
}

export function availableEngines() {
  return Object.fromEntries(engines.map((engine) => [engine, Boolean(candidates(engine).length)]));
}

export function credentialStoreOption(store) {
  return `cli_auth_credentials_store=${JSON.stringify(store)}`;
}

export function isolatedCodexEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => isolatedEnvNames.has(name.toUpperCase())));
}

export function isolatedCodexArgs(store, { imageGeneration = false, permissions = ["--sandbox", "read-only"] } = {}) {
  return [
    "exec", "--json", "--color", "never", "--ephemeral", ...permissions, "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules",
    "-c", 'approval_policy="never"', "-c", credentialStoreOption(store), "-c", 'web_search="disabled"', "-c", "mcp_servers={}",
    "-c", "project_doc_max_bytes=0", "-c", "skills.include_instructions=false", "-c", "skills.bundled.enabled=false",
    "-c", "include_environment_context=false", "--disable", "shell_tool", "--disable", "view_image",
    imageGeneration ? "--enable" : "--disable", "image_generation", "--disable", "plugins", "--disable", "hooks", "--disable", "apps",
    "--disable", "sleep_tool", "--disable", "memories", "--disable", "multi_agent", "--disable", "multi_agent_v2", "-",
  ];
}

function checkLogin([command, args], store) {
  return new Promise((resolve) => {
    execFile(command, [...args, "login", "status", "-c", credentialStoreOption(store)], {
      cwd: workDirectory, timeout: 3_000, maxBuffer: 16 * 1024, windowsHide: true,
    }, (error, stdout, stderr) => {
      const output = `${stdout}\n${stderr}`;
      if (!error) {
        const method = /Logged in using ChatGPT/i.test(output) ? "chatgpt"
          : /Logged in using (?:an? )?API key/i.test(output) ? "api_key" : undefined;
        resolve({ state: "ready", method });
      } else {
        resolve({ state: /^Not logged in\s*$/im.test(output) ? "login_required" : "unavailable" });
      }
    });
  }).catch(() => ({ state: "unavailable" }));
}

let codexProbe;

async function findCodex() {
  const installed = candidates("codex");
  if (!installed.length) return { status: { state: "not_installed" } };
  // The CLI can exchange an assertion on login status in environments configured for federation.
  if (process.env.OPENAI_FEDERATION_RULE_ID || process.env.OPENAI_IDENTITY_TOKEN_FILE) {
    return { status: { state: "external_auth" } };
  }
  let loginRequired = false;
  for (const executable of installed.slice(0, 3)) {
    const result = await checkLogin(executable, "file");
    if (result.state === "ready") return { status: result, executable, store: "file" };
    if (result.state !== "login_required") continue;
    loginRequired = true;
    const keyring = await checkLogin(executable, "keyring");
    if (keyring.state === "ready") return { status: keyring, executable, store: "keyring" };
  }
  return { status: { state: loginRequired ? "login_required" : "unavailable" } };
}

export function checkedEngine(engine) {
  if (engine === "codex") {
    codexProbe ??= findCodex().finally(() => { codexProbe = undefined; });
    return codexProbe;
  }
  const executable = candidates("claude")[0];
  return { status: { state: executable ? "installed" : "not_installed" }, executable };
}

export async function engineStatuses() {
  const { status: codex } = await checkedEngine("codex");
  return { codex, claude: checkedEngine("claude").status };
}
