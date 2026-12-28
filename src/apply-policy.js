import { DEFAULT_SETTINGS, OFAI } from './state.js';
import { parseLibraryPath } from './library.js';

export const AUTO_APPLY_REGION_KEYS = ['ws', 'chats', 'worldbooks', 'characters', 'presets', 'other'];

// 默认值只有一份，在 state.js 的 DEFAULT_SETTINGS.autoApplyRegions 里。
// 这里复制的是一份快照，不是同一个对象，别让 UI 的改动污染出厂默认。
export const DEFAULT_AUTO_APPLY_REGIONS = { ...DEFAULT_SETTINGS.autoApplyRegions };

export const AUTO_APPLY_REGION_META = [
    // 这里是给第一次打开设置的人看的：先说人话“能改什么”，不要摆内部路径当解释。
    // 真正的区域键仍由 regionForTarget 映射，技术路径不属于界面文案。
    { key: 'ws', label: '工作区文件', desc: '你交给 AI 的工作区文件' },
    { key: 'chats', label: '当前聊天消息', desc: '这个角色当前聊天的消息' },
    { key: 'worldbooks', label: '世界书', desc: '背景设定和世界资料' },
    { key: 'characters', label: '角色卡', desc: '角色的名字、设定等资料' },
    { key: 'presets', label: '补全预设', desc: '控制回复风格和参数的配置' },
    { key: 'other', label: '其他酒馆内容', desc: '正则、作者注释、用户人设、界面样式、扩展设置' },
];

export function normalizeAutoApplyRegions(raw) {
    const out = { ...DEFAULT_AUTO_APPLY_REGIONS };
    if (raw && typeof raw === 'object') {
        AUTO_APPLY_REGION_KEYS.forEach((k) => {
            if (raw[k] != null) out[k] = !!raw[k];
        });
    }
    return out;
}

export function regionForTarget(target) {
    const parsed = parseLibraryPath(target);
    const kind = parsed?.kind || '';
    if (kind === 'ws' || kind === 'workspace_files' || kind === 'workspaces' || kind === 'ws_conversations' || kind === 'ws_conversation') return 'ws';
    if (kind === 'chat_floor' || kind === 'chat_range' || kind === 'chat_current' || kind === 'chats' || kind === 'chat_character' || kind === 'chat_file') return 'chats';
    if (kind === 'worldbook' || kind === 'worldbook_entry' || kind === 'worldbooks') return 'worldbooks';
    if (kind === 'character' || kind === 'character_field' || kind === 'character_ext' || kind === 'characters') return 'characters';
    if (kind === 'preset' || kind === 'preset_entry' || kind === 'presets') return 'presets';
    const top = String(target || '').replace(/\\/g, '/').split('/')[0].toLowerCase();
    if (top === 'ws' || top === 'files' || top === '.' || top === 'workspaces') return 'ws';
    if (top === 'chats' || top === 'chat') return 'chats';
    if (top === 'worldbooks' || top === 'worldbook' || top === 'wi') return 'worldbooks';
    if (top === 'characters' || top === 'character') return 'characters';
    if (top === 'presets' || top === 'preset') return 'presets';
    return 'other';
}

export function shouldAutoApplyTarget(target) {
    const regions = normalizeAutoApplyRegions(OFAI.settings?.autoApplyRegions);
    return !!regions[regionForTarget(target)];
}

export function pendingWriteHint(target) {
    // 只留事实与机制：写入挂起了、对话暂停了、范围由用户勾选决定。
    // 不替模型写用户台词，也不写"去哪个界面点哪个按钮"。
    return '待应用 ' + (target || '') + '：该区域未启用自动应用，写入尚未执行，等待用户选择应用或丢弃。';
}

function scanPending(hist) {
    return (hist || []).some((m) => (m.actions || []).some((a) => (
        a && a.pending && !a.applied && !a.failed && a.type !== 'find'
    )));
}

export function hasUnresolvedPendingWrites() {
    if (scanPending(OFAI.convHistory)) return true;
    return (OFAI.workers || []).some((w) => scanPending(w.convHistory));
}

/* ── 等确认的登记表：**按会话**一份 ──────────────────────────────────────────────
 *
 * 以前只有一格（`OFAI.writeConfirmWait`）。一条会话在等的时候无所谓，两条同时等就串了：
 * 用户在乙那边点「应用」，甲那一轮也会被一起放行 —— 而甲那边根本没被确认过。
 *
 * 现在按会话存：谁的确认谁来放行。不给会话 id 时是"**全都放行**"，只给停止/收尾那种
 * "这一轮别等了"的场合用。
 */
function 等待表() {
    if (!(OFAI.writeConfirmWait instanceof Map)) OFAI.writeConfirmWait = new Map();
    return OFAI.writeConfirmWait;
}

/* 排障用的细账：`OFAI.debugWriteConfirm = true` 之后，谁挂的、谁放的、放的什么，
 * 全记在 `OFAI.writeConfirmLog` 里（只留最近 80 条）。平时一条不写、一分钱不花。 */
export function 记确认账(op, 补充) {
    if (!OFAI.debugWriteConfirm) return;
    const 账 = (OFAI.writeConfirmLog = Array.isArray(OFAI.writeConfirmLog) ? OFAI.writeConfirmLog : []);
    账.push({ at: Date.now(), op, ...(补充 || {}) });
    if (账.length > 80) 账.splice(0, 账.length - 80);
}

/** 还有没有哪条会话在等用户按「应用 / 丢弃」。 */
export function 有人在等确认(conversationId) {
    const 表 = 等待表();
    if (conversationId == null) return 表.size > 0;
    return 表.has(String(conversationId || ''));
}

export function waitForWriteConfirm(conversationId) {
    const key = String(conversationId || '');
    const 表 = 等待表();
    const 已有 = 表.get(key);
    if (已有) return 已有.promise;
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    表.set(key, { promise, resolve, at: Date.now() });
    记确认账('wait', { key });
    return promise;
}

export function resolveWriteConfirm(decision, conversationId) {
    const 表 = 等待表();
    const 结果 = decision || 'apply';
    记确认账('resolve', { 结果, 会话入参: String(conversationId || ''), 表里的键: [...表.keys()] });
    if (conversationId == null || conversationId === '') {
        for (const [k, w] of [...表.entries()]) {
            表.delete(k);
            try { if (w && typeof w.resolve === 'function') w.resolve(结果); } catch { /* ignore */ }
        }
        return;
    }
    const key = String(conversationId);
    const w = 表.get(key);
    表.delete(key);
    if (w && typeof w.resolve === 'function') w.resolve(结果);
}

export function abortWriteConfirmIfIdle() {
    if (!OFAI.isGenerating) resolveWriteConfirm('abort');
}
