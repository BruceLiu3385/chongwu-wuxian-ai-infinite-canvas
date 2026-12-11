import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { dataDirectory } from './runtime.mjs';

const dir = join(dataDirectory, 'skills');
const limit = 256 * 1024;
const result = (res, status, value) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
};
function problem(message, status = 400) { return Object.assign(new Error(message), { publicMessage: message, status }); }
async function readLimited(stream, max) {
  const chunks = [];
  let count = 0;
  for await (const chunk of stream) {
    count += chunk.length;
    if (count > max) throw problem('技能材料过长。', 413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
function githubRaw(value) {
  let url;
  try { url = new URL(value); } catch { throw problem('请填写 GitHub 中具体 Markdown 文件的链接。'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !url.pathname.toLowerCase().endsWith('.md')) throw problem('需要 HTTPS 的 GitHub Markdown 文件地址。');
  if (url.hostname === 'github.com') {
    const [,owner,repo,blob,...rest] = url.pathname.split('/');
    if (blob !== 'blob' || rest.length < 2) throw problem('请打开具体的 SKILL.md，再复制链接。');
    url = new URL(['',owner,repo,...rest].join('/'), 'https://raw.githubusercontent.com');
  }
  if (url.hostname !== 'raw.githubusercontent.com') throw problem('仅支持 GitHub 文件链接。');
  url.search = ''; url.hash = '';
  return url;
}
export async function handleSkills(req,res,url) {
  if (url.pathname !== '/cw/skills' && !url.pathname.startsWith('/cw/skills/')) return false;
  const route = url.pathname.slice('/cw/skills'.length);
  if (route === '/preview' && req.method === 'GET') {
    const raw = githubRaw(url.searchParams.get('url'));
    let remote;
    try { remote = await fetch(raw, { redirect: 'error', signal: AbortSignal.timeout(20000) }); }
    catch { throw problem('暂时无法连接 GitHub。也可以选择已下载的 SKILL.md。', 502); }
    if (!remote.ok) throw problem('GitHub 未返回这个技能文件。', 502);
    result(res,200,{ body: await readLimited(remote.body,limit), source: raw.href }); return true;
  }
  await mkdir(dir,{recursive:true});
  if (!route && req.method === 'GET') {
    const skills=[];
    for (const file of (await readdir(dir)).filter(f=>/^[0-9a-f]{32}\.json$/.test(f))) {
      const {id,name,source} = JSON.parse(await readFile(join(dir,file),'utf8'));
      skills.push({id,name,source});
    }
    result(res,200,{skills:skills.sort((a,b)=>a.name.localeCompare(b.name))}); return true;
  }
  if (!route && req.method === 'POST') {
    let data;
    try { data = JSON.parse(await readLimited(req, limit+1024)); } catch (e) { throw e.publicMessage ? e : problem('无效的技能材料。'); }
    if (typeof data.name !== 'string' || !data.name.trim() || data.name.length>120 || typeof data.body!=='string' || !data.body.trim() || Buffer.byteLength(data.body)>limit) throw problem('请填写技能名称，并确认 Markdown 正文。');
    const id = createHash('sha256').update(data.body).digest('hex').slice(0,32);
    const skill={id,name:data.name.trim(),body:data.body,source:typeof data.source==='string'?data.source.slice(0,600):''};
    const tmp = join(dir,randomUUID()+'.tmp');
    await writeFile(tmp,JSON.stringify(skill));await rename(tmp,join(dir,id+'.json'));
    result(res,201,{id,name:skill.name});return true;
  }
  if (/^\/[0-9a-f]{32}$/.test(route)) {
    const file=join(dir,route.slice(1)+'.json');
    try {
      if (req.method==='GET') {result(res,200,JSON.parse(await readFile(file,'utf8')));return true;}
      if (req.method==='DELETE') {await unlink(file);result(res,200,{ok:true});return true;}
    } catch(e) {if(e.code==='ENOENT')throw problem('找不到该技能。',404);throw e;}
  }
  throw problem('技能操作不存在。',404);
}
