import { mkdtempSync, realpathSync } from "node:fs";
import { lstat, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";

const prefix = "chongwu-agent-";
const byteLimit = 32 * 1024 * 1024;

function inside(parent, path) {
  const child = relative(parent, path);
  return Boolean(child) && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

function imageType(buffer) {
  if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (buffer.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return "image/jpeg";
  if (buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (["GIF87a", "GIF89a"].includes(buffer.toString("ascii", 0, 6))) return "image/gif";
  return null;
}

export function createArtifactWorkspace() {
  const parent = realpathSync(tmpdir());
  const path = mkdtempSync(join(parent, prefix));
  return { path, parent, output: join(path, "generated_images") };
}

export async function readRunImages({ path, output }, { notBefore = 0 } = {}) {
  let resolved;
  try { resolved = await realpath(output); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
  if (!inside(path, resolved) || resolved !== output) return [];
  const files = await readdir(resolved, { withFileTypes: true });
  const images = [];
  let used = 0;
  for (const file of files) {
    if (!file.isFile() || !/\.(?:png|jpe?g|webp|gif)$/i.test(file.name)) continue;
    const imagePath = join(resolved, file.name);
    const info = await lstat(imagePath);
    if (!info.isFile() || info.nlink !== 1 || info.mtimeMs < notBefore || !info.size || used + info.size > byteLimit) continue;
    const data = await readFile(imagePath);
    const type = imageType(data);
    if (!type || used + data.length > byteLimit) continue;
    used += data.length;
    images.push({ type, data, name: file.name });
  }
  return images;
}

export async function removeArtifactWorkspace({ path, parent }) {
  const resolved = await realpath(path).catch(() => null);
  if (resolved === path && inside(parent, resolved) && basename(resolved).startsWith(prefix)) {
    await rm(resolved, { recursive: true, force: true, maxRetries: 2 });
  }
}
