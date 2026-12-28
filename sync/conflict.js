/* 冲突保留：文件 / 工作区两边都改过时，本机这份**不许消失**。
 *
 * 会话的冲突处理是"另开一条分支"（sync/branch.js）；文件和工作区没有分支这个概念，
 * 以前的做法是「按服务端为准」—— 服务器那份覆盖本机，本机改动连个痕迹都不留。
 * 用户的原话是「不能丢用户的聊天记录」，文件与工作区同理：两边都改过时，
 * 谁当主谁当副本可以商量，"直接丢一边"不行。
 *
 * 所以这里只做一件事：把**输的那一份**原样存成副本，然后让它作为一条**新实体**同步上去：
 *   · 文件     → 同目录 `<名字>（冲突副本 20261204-093012）<扩展名>`
 *   · 工作区   → `.ofai/conflicts/workspace-20261204-093012.json`（工作区名/设置/时间戳）
 *
 * 与"服务器优先"不冲突：同一个路径上服务器那份永远不被覆盖（本机这份换了新路径），
 * 两边的版本因此都活在服务器上 —— 与会话分支同一条规矩。
 */

import { addLog } from '../ui/log.js';
import { readWorkspaceFile as 读文件, peekWorkspaceFile as 偷看文件, writeWorkspaceFile as 写文件, listWorkspaceFiles } from '../persist/files.js';

const KSEP = '\u0000';

/** 20261204-093012（本地时间，人能读） */
function stamp(d = new Date()) {
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 把路径拆成 目录/名字/扩展名，拼副本名时不破坏原有目录结构。 */
function copyName(relPath, ts) {
    const path = String(relPath || '');
    const slash = path.lastIndexOf('/');
    const dir = slash >= 0 ? path.slice(0, slash + 1) : '';
    const name = slash >= 0 ? path.slice(slash + 1) : path;
    const dot = name.lastIndexOf('.');
    const base = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    return `${dir}${base}（冲突副本 ${ts}）${ext}`;
}

/**
 * 保存输的那一份。返回 `{ kind, wsId, path }`（没保存成返回 null）。
 * 永远不抛：冲突处理失败不该把整次回写带崩。
 */
export async function preserveConflictCopy(kind, id, ent, why = '两边都改过') {
    try {
        const ts = stamp();
        globalThis.__ofaiConflictWhy = { kind: String(kind), id: String(id || ''), ent: ent ? { id: String(ent.id || ''), path: String(ent.path || ''), keys: Object.keys(ent).length } : null, 步: 'start' };
        if (String(kind) === 'file') {
            /* 文件实体的 id 就是 `wsId + KSEP + path`：实体上**没有** workspaceId 字段，
             * 别按字段取（实测拿到的键只有 kind/id/title/rev/seq/digest/size/updatedAt/path）。 */
            const rawId = String((ent && ent.id) || id || '');
            const sep = rawId.indexOf(KSEP);
            const wsId = String((ent && ent.workspaceId) || (sep > 0 ? rawId.slice(0, sep) : ''));
            // 文件实体的 `path` 是服务器上的正文文件名（ofai-acct-f-…json），不是工作区相对路径；
            // 相对路径只在 id 里：`wsId + KSEP + 相对路径`。
            const rel = String(sep > 0 ? rawId.slice(sep + 1) : ((ent && ent.path) || ""));
            globalThis.__ofaiConflictWhy.步 = 'derive';
            globalThis.__ofaiConflictWhy.wsId = wsId; globalThis.__ofaiConflictWhy.rel = rel;
            if (!wsId || !rel) { globalThis.__ofaiConflictWhy.退出 = 'wsId/rel 空'; return null; }
            /* ⚠️ 先用 peek（纯本机、不走网络闸门）：刚写完的那一份如果被闸门当成
             * 「本机没有正文」去服务器取，拿回来的会是上一次上传的旧版本 —— 副本就成了旧内容。
             * 实测：write→450ms→readWorkspaceFile 仍读到 v1，peek 读到 v2。 */
            let rec = null;
            try { rec = await 偷看文件(wsId, rel); } catch { rec = null; }
            if (!rec || (rec.text == null && !rec.blob)) rec = await 读文件(wsId, rel);
            globalThis.__ofaiConflictWhy.有记录 = !!rec; globalThis.__ofaiConflictWhy.键 = rec ? Object.keys(rec).slice(0, 10) : [];
            if (!rec) { globalThis.__ofaiConflictWhy.退出 = '读文件为空'; return null; }
            const content = rec.text != null ? rec.text : (rec.blob || '');
            /* 副本放在**同一个工作区里、同目录加后缀**：它会作为一条**新文件实体**同步上去，
             * 于是两台设备各自那一版都活在服务器上（与会话分支同一个道理：两边都得留，
             * 就拆成两个独立实体，而不是让其中一边消失在本机）。 */
            /* 幂等：同一条本机版本可能被两个触发点先后判成"输了"——例如自动回写刚成功、
             * 写后观察窗发现远端被另一台更新、紧接着手动/队列里的第二次推送又走一遍冲突处理。
             * 以前每次都按当前秒生成一个新副本名，结果同一份内容被复制成两份甚至多份（实测两秒内两份）。
             * 写副本前先看同目录下已有的冲突副本里有没有内容完全相同的一份；有就复用，不重复落盘/上传。 */
            let 已有副本 = '';
            try {
                if (typeof content === 'string') {
                    const slash = rel.lastIndexOf('/');
                    const dir = slash >= 0 ? rel.slice(0, slash + 1) : '';
                    const name = slash >= 0 ? rel.slice(slash + 1) : rel;
                    const dot = name.lastIndexOf('.');
                    const base = dot > 0 ? name.slice(0, dot) : name;
                    const ext = dot > 0 ? name.slice(dot) : '';
                    const 前缀 = `${dir}${base}（冲突副本 `;
                    const all = await listWorkspaceFiles(wsId, undefined, { localOnly: true });
                    for (const f of all) {
                        if (!f || f.bodyMissing === true) continue;
                        const fp = String(f.path || '');
                        if (!fp.startsWith(前缀) || (ext && !fp.endsWith(ext))) continue;
                        const other = await 偷看文件(wsId, fp);
                        if (!other || other.bodyMissing === true) continue;
                        if (typeof other.text === 'string' && other.text === content) { 已有副本 = fp; break; }
                    }
                }
            } catch { /* 查不到已有副本就按新副本写 */ }
            if (已有副本) {
                globalThis.__ofaiConflictReused = { kind: 'file', wsId, path: 已有副本, at: Date.now() };
                return { kind: 'file', wsId, path: 已有副本, reused: true };
            }
            const 新路径 = copyName(rel, ts);
            await 写文件(wsId, 新路径, content, rec.mime);
            globalThis.__ofaiConflictKept = { kind: 'file', wsId, path: 新路径, at: Date.now() };
            addLog('账号同步：文件两边都改过，本机这份另存为副本', 新路径);
            return { kind: 'file', wsId, path: 新路径 };
        }
        if (String(kind) === 'workspace') {
            const wsId = String(id || '');
            if (!wsId) return null;
            const 路径 = `.ofai/conflicts/workspace-${ts}.json`;
            await 写文件(wsId, 路径, {
                why,
                workspaceId: wsId,
                title: String((ent && ent.title) || ''),
                updatedAt: Number((ent && ent.updatedAt) || 0),
                savedAt: Date.now(),
                note: '本机这一份在冲突里让位给了服务器那份，原文留档在这里。',
            }, 'application/json');
            globalThis.__ofaiConflictKept = { kind: 'workspace', wsId, path: 路径, at: Date.now() };
            addLog('账号同步：工作区两边都改过，本机这份留档', wsId + ' → ' + 路径);
            return { kind: 'file', wsId, path: 路径 };
        }
        return null;
    } catch (e) {
        globalThis.__ofaiConflictErr = (e && e.message) || String(e);
        return null;
    }
}
