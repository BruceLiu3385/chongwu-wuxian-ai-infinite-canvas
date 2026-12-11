import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  'node-dir': { type: 'string' },
  'web-dist': { type: 'string' },
  'iscc': { type: 'string' },
  'portable-only': { type: 'boolean' },
} });
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const webDist = resolve(values['web-dist'] || join(root, 'apps/web/dist'));
const version = (await readFile(join(root, 'VERSION'), 'utf8')).trim();
if (!/^v\d+\.\d+\.\d+$/.test(version)) throw Error('The VERSION file must contain a version like v0.2.0.');
if (!values['node-dir']) throw Error('Use --node-dir with the extracted official Windows x64 Node.js v24.24.0 distribution.');
if (process.platform !== 'win32' && !values['portable-only']) throw Error('Use a Windows host with Inno Setup 6 for the installer.');
const nodeDir = resolve(values['node-dir']);
const node = await readFile(join(nodeDir, 'node.exe'));
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
// Published in the signed release manifest at https://nodejs.org/en/blog/release/v24.24.0.
const nodeDigest = '48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e';
if (digest(node) !== nodeDigest) throw Error('The Windows x64 Node.js executable does not match the official v24.24.0 SHA-256.');

const require = createRequire(join(root, 'packages/workbench/package.json'));
const { zipSync } = require('fflate');
const { build } = createRequire(require.resolve('vite/package.json'))('esbuild');
const records = Object.create(null);

async function add(file, destination = file) {
  records[destination] = new Uint8Array(await readFile(join(root, file)));
}

async function addTree(source, destination, include = () => true) {
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const local = join(source, entry.name);
    const target = destination + '/' + entry.name;
    if (entry.isDirectory()) await addTree(local, target, include);
    else if (entry.isFile() && include(target)) records[target] = new Uint8Array(await readFile(local));
  }
}

await stat(join(webDist, 'index.html'));
await addTree(webDist, 'apps/web/dist');
for (const entry of await readdir(join(root, 'chongwu'), { withFileTypes: true })) {
  if (entry.isFile() && /\.(mjs|md|ps1|py|txt)$/i.test(entry.name) && !/(?:\.test\.mjs$|^package\.mjs$)/.test(entry.name)) await add('chongwu/' + entry.name);
}
for (const section of ['chongwu/agent', 'chongwu/video']) {
  await addTree(join(root, section), section, path => /\.(mjs|md|py)$/i.test(path) && !/(?:\.test\.mjs$|\/mcp\.mjs$)/.test(path));
}
for (const path of ['启动崇伍无限画布.cmd', 'README.md', 'README.upstream.md', 'LICENSE', 'VERSION']) await add(path);
const browserCore = dirname(require.resolve('playwright-core/package.json'));
await addTree(browserCore, 'vendor/playwright-core');
records['runtime/node.exe'] = new Uint8Array(node);
records['licenses/Node.js-LICENSE.txt'] = new Uint8Array(await readFile(join(nodeDir, 'LICENSE')));

const mcp = await build({
  absWorkingDir: root, entryPoints: ['chongwu/agent/mcp.mjs'], bundle: true, platform: 'node', target: 'node24', format: 'esm',
  write: false, metafile: true, legalComments: 'inline',
  banner: { js: 'import { createRequire as makeRequire } from "node:module"; const require = makeRequire(import.meta.url);' },
});
records['chongwu/agent/mcp.mjs'] = mcp.outputFiles[0].contents;
const seen = new Set();
for (const file of Object.keys(mcp.metafile.inputs)) {
  const last = file.lastIndexOf('node_modules/');
  if (last < 0) continue;
  const parts = file.slice(last + 'node_modules/'.length).split('/');
  const pkg = parts[0].startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  const pkgDir = resolve(root, file.slice(0, last) + 'node_modules/' + pkg);
  if (seen.has(pkgDir)) continue;
  seen.add(pkgDir);
  const manifest = JSON.parse(await readFile(join(pkgDir, 'package.json'), 'utf8'));
  for (const entry of await readdir(pkgDir, { withFileTypes: true })) {
    if (!entry.isFile() || !/^(license|licence|copying|notice)(\.|$)/i.test(entry.name)) continue;
    records['licenses/mcp/' + pkg + '-' + manifest.version + '/' + entry.name] = new Uint8Array(await readFile(join(pkgDir, entry.name)));
  }
}

const out = join(root, 'release');
const stem = 'ChongwuCanvas-' + version + '-Windows-x64';
await mkdir(out, { recursive: true });
const products = [];
if (!values['portable-only']) {
  const stage = await mkdtemp(join(out, '.windows-stage-'));
  try {
    const payload = join(stage, 'payload');
    records['chongwu/installed.marker'] = Buffer.from('ChongwuCanvas Windows installer\n');
    for (const [path, bytes] of Object.entries(records)) {
      const target = join(payload, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, bytes);
    }
    const innoSource = join(stage, 'setup.iss');
    const script = await readFile(join(root, 'chongwu/installer/setup.iss'), 'utf8');
    await writeFile(innoSource, '\uFEFF' + script.replace(/^\uFEFF/, ''));
    const compiler = values.iscc ? resolve(values.iscc) : 'ISCC.exe';
    const result = spawnSync(compiler, ['/Qp', '/O' + out, '/F' + stem + '-Setup', '/DAppVersion=' + version.slice(1), '/DStageDir=' + payload, innoSource], { stdio: 'inherit' });
    if (result.error) throw Error('Could not run Inno Setup. Use --iscc with its ISCC.exe location.', { cause: result.error });
    if (result.status !== 0) throw Error('Inno Setup compilation failed.');
    products.push(stem + '-Setup.exe');
  } finally {
    delete records['chongwu/installed.marker'];
    if (dirname(stage) === out && relative(out, stage).startsWith('.windows-stage-')) await rm(stage, { recursive: true, force: true });
  }
}
const zipEntries = Object.fromEntries(Object.entries(records).map(([path, bytes]) => [stem + '/' + path, bytes]));
const zipName = stem + '-Portable.zip';
await writeFile(join(out, zipName), zipSync(zipEntries, { level: 5 }));
products.push(zipName);
const lines = [];
for (const name of products) {
  const file = await readFile(join(out, name));
  const hash = digest(file);
  lines.push(hash + '  ' + name);
  console.log(relative(root, join(out, name)), file.length + ' bytes', 'SHA256', hash);
}
await writeFile(join(out, stem + '-SHA256SUMS.txt'), lines.join('\n') + '\n');
