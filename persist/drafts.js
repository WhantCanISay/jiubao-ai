// 新建会话的“本地草稿”登记处。
//
// 点「新建会话」只在这里放一条内存草稿：不写 IndexedDB、不标同步脏、不推服务器。
// 它像 DSH 的空白会话一样可以立即切换；第一次真正发送时才由 persist/settings.js
// 的 materializeLocalDraft() 用同一个 id 落库并进入正常同步。正文不会进这个模块的持久层，
// 因此别的设备绝不会看到一堆从未说过话的空会话。
import { OFAI, createEmptySession } from '../src/state.js';
import { uid } from '../src/util.js';

const DRAFTS = new Map();

export function createLocalDraft(workspaceId, title = '新建会话') {
    const wsId = String(workspaceId || '');
    if (!wsId) throw new Error('新建会话需要工作区');
    const now = Date.now();
    const rec = {
        id: uid('cv'), workspaceId: wsId, title: String(title || '新建会话'),
        createdAt: now, updatedAt: now, session: createEmptySession(), localDraft: true,
    };
    DRAFTS.set(rec.id, rec);
    return rec;
}

/** 内部返回原登记对象；仅持久层用于保持全局正在编辑的那份和草稿同步。外部取快照用 localDraftSnapshot。 */
export function localDraftOf(id) { return DRAFTS.get(String(id || '')) || null; }
export function isLocalDraft(id) { return DRAFTS.has(String(id || '')); }
export function localDraftSnapshot(id) {
    const d = localDraftOf(id);
    if (!d) return null;
    return { ...d, session: d.session || createEmptySession() };
}
export function listAllLocalDrafts() { return [...DRAFTS.values()]; }
export function listLocalDrafts(workspaceId) {
    const ws = String(workspaceId || '');
    return listAllLocalDrafts().filter((d) => d.workspaceId === ws)
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}
export function updateLocalDraft(id, patch) {
    const d = localDraftOf(id);
    if (!d) return null;
    if (patch && patch.session) d.session = patch.session;
    if (patch && patch.title != null) d.title = String(patch.title);
    if (patch && patch.updatedAt != null) d.updatedAt = Number(patch.updatedAt) || Date.now();
    return d;
}
export function dropLocalDraft(id) { return DRAFTS.delete(String(id || '')); }
export function dropLocalDraftsForWorkspace(workspaceId) {
    const ws = String(workspaceId || '');
    let n = 0;
    for (const [id, d] of [...DRAFTS]) if (d.workspaceId === ws) { DRAFTS.delete(id); n += 1; }
    return n;
}
export function allLocalDraftsForTest() {
    return [...DRAFTS.values()].map((d) => ({ id: d.id, workspaceId: d.workspaceId, title: d.title, updatedAt: d.updatedAt, messages: d.session?.convHistory?.length || 0 }));
}
export function resetLocalDraftsForTest() { DRAFTS.clear(); }

// OFAI 只用于让测试/诊断能确认“当前指针不是服务器记录”，不参与草稿内容存储。
export function currentIsLocalDraft() { return DRAFTS.has(String(OFAI.currentConversationId || '')); }
