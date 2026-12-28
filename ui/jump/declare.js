// 跳转胶囊的"先声明、后引用"——像 C89 的函数前声明。
//
// 为什么要这一层（不是花活，是被正文里的 URL 逼出来的）：
//   正文里直接写 `[标签](ofai://ws/说明书.txt#L37&hl=…)`，模型得自己拼路径、自己编码、
//   自己记住哪种写法能吃；拼错了用户点下去才发现（"找不到文件"）。而且同一颗胶囊在正文里
//   出现两次就要抄两遍，抄第二遍时经常抄歪。
//
// 声明式是反过来的：
//   ① 先在工具里一次性声明一批（id → 去哪 + 看什么），工具**当场校验**并回话；
//   ② 正文里只写引用 `[[跳转:a1]]`，渲染时按声明展开成芯片；
//   ③ 声明随会话落库（conv.jumpDecl），刷新/换设备回来照样能展开。
//
// 这一层不做"必须声明"的强制：老消息里的 inline 芯片照旧走 prepareJumps。
import { getConversation, putConversation } from '../../src/persist.js';
import { parseJumpHref } from './registry.js';
import { OFAI } from '../../src/state.js';

const 引用正则 = /\[\[(?:跳转|jump)\s*[:：]\s*([A-Za-z0-9_-]{1,24})\s*\]\]/g;

/** 当前会话的声明表：id → {id, 标签, 去, 要看, 展示}。渲染路径是同步的，所以放内存里。 */
function 表() {
    const S = OFAI || (globalThis.OFAI = {});
    if (!S.jumpDecl || typeof S.jumpDecl !== 'object') S.jumpDecl = {};
    return S.jumpDecl;
}

export function 装声明(对象) {
    const S = OFAI || (globalThis.OFAI = {});
    S.jumpDecl = (对象 && typeof 对象 === 'object') ? 对象 : {};
    return S.jumpDecl;
}

export function 取声明(id) {
    return 表()[String(id || '')] || null;
}

/** 新会话/换会话时把声明表从会话记录里读回内存。 */
export async function 同步声明(convId) {
    const id = convId || (OFAI && OFAI.currentConversationId) || '';
    if (!id) { 装声明({}); return {}; }
    try {
        const conv = await getConversation(id);
        装声明((conv && conv.jumpDecl) || {});
    } catch {
        装声明({});
    }
    return 表();
}

/**
 * 把正文里的 `[[跳转:a1]]` 展开成标准 markdown 链接（`prepareJumps` 再把它变成芯片）。
 * 声明不存在时退化成"只留标签"的纯文字 —— 宁可少一颗芯片，也不能在正文里留一串乱码。
 */
export function 展开引用(text) {
    const src = String(text || '');
    if (src.indexOf('[[') < 0) return src;
    return src.replace(引用正则, (全, id) => {
        const d = 取声明(id);
        if (!d) return '（跳转「' + id + '」未声明）';
        const 标签 = String(d.标签 || id).replace(/[\[\]\n]/g, ' ');
        // 「展示」是声明里写的"要落到哪一层"（例如直达编辑弹窗）。它必须跟着链接走，
        // 否则点开以后这一层信息就丢了，落点又退化成"打开父面板"。
        const 展示 = String(d.展示 || '').trim();
        const 尾巴 = 展示 ? (String(d.去 || '').indexOf('?') >= 0 ? '&' : '?') + '展示=' + encodeURIComponent(展示) : '';
        return '[' + 标签 + '](ofai://' + String(d.去 || '') + 尾巴 + ')';
    });
}

/** 目标路径现在还在不在。'未确认' = 这一类没有便宜的存在性检查，交给跳转时定。 */
export async function 校验目标(去) {
    const raw = String(去 || '').trim();
    if (!raw) return { 可解析: false, 说明: '缺少目标路径' };
    const spec = parseJumpHref('ofai://' + raw);
    if (!spec || !spec.path) return { 可解析: false, 说明: '路径写法认不出来：' + raw };
    const top = spec.path.split('/')[0].toLowerCase();
    const 段 = spec.path.split('/');
    try {
        if (top === 'ws' || top === 'files') {
            const rel = String(spec.path).replace(/^(ws|files)\/+/, '');
            const P = await import('../../src/persist.js');
            const 名单 = await P.listWorkspaceFiles((OFAI && OFAI.currentWorkspaceId) || undefined);
            const 有 = (Array.isArray(名单) ? 名单 : []).some((f) => {
                const p = typeof f === 'string' ? f : (f.path || f.name || '');
                return p === rel || p.replace(/^\.\//, '') === rel;
            });
            if (!有 && 名单 && 名单.length) {
                // 再试一次"把第一段当工作区名"的写法（AI 常这么写）
                const 换 = rel.slice(rel.indexOf('/') + 1);
                const 有2 = 换 && 名单.some((f) => {
                    const p = typeof f === 'string' ? f : (f.path || f.name || '');
                    return p === 换;
                });
                if (!有2) return { 可解析: false, 说明: '工作区里没有这个文件：' + rel, 可尝试: 'ws/' + (名单[0] && (名单[0].path || 名单[0].name || 名单[0])) };
            }
            return { 可解析: true, 说明: '文件在' };
        }
        if (top === 'chats') {
            const n = Number(段[2] ?? 段[1]);
            const c = (window.SillyTavern && window.SillyTavern.getContext) ? window.SillyTavern.getContext() : null;
            const 层数 = Array.isArray(c && c.chat) ? c.chat.length : 0;
            if (/^@current$/i.test(段[1]) || /^\d+$/.test(段[1])) {
                const idx = /^\d+$/.test(段[1]) ? Number(段[1]) : n;
                if (Number.isInteger(idx) && (idx < 0 || idx >= 层数)) {
                    return { 可解析: false, 说明: '当前聊天只有 ' + 层数 + ' 层（0..' + Math.max(0, 层数 - 1) + '），没有第 ' + idx + ' 层' };
                }
            }
            return { 可解析: true, 说明: '楼层在' };
        }
        if (top === 'characters') {
            const 名 = decodeURIComponent(段[1] || '');
            const c = window.SillyTavern && window.SillyTavern.getContext ? window.SillyTavern.getContext() : null;
            const 有 = ((c && c.characters) || []).some((x) => String(x.name || '') === 名 || String(x.avatar || '') === 名);
            return 有 ? { 可解析: true, 说明: '角色卡在' } : { 可解析: false, 说明: '没有叫「' + 名 + '」的角色卡' };
        }
        if (top === 'ui') {
            const 选择器 = String(spec.path).replace(/^ui\//i, '').split('?')[0];
            if (/^[#.\[]/.test(选择器)) {
                try {
                    return document.querySelector(选择器)
                        ? { 可解析: true, 说明: '控件在' }
                        : { 可解析: false, 说明: '页面上没有 ' + 选择器 };
                } catch { return { 可解析: '未确认', 说明: '选择器写法可能不对' }; }
            }
        }
        if (top === 'personas') { return { 可解析: '未确认', 说明: 'persona 由跳转时确认' }; }
        return { 可解析: '未确认', 说明: '这一类由跳转时确认（' + top + '）' };
    } catch (e) {
        return { 可解析: '未确认', 说明: String((e && e.message) || e).slice(0, 80) };
    }
}

/**
 * 声明一批跳转胶囊。
 *
 * @param {Array<{id:string,标签:string,去:string,要看?:string[],展示?:string}>} 项列表
 * @returns {Promise<{已声明:Array, 用法:string, 有问题:Array}>}
 */
export async function 声明跳转(项列表) {
    const 表对象 = 表();
    const 已声明 = [];
    const 有问题 = [];
    for (const 项 of (Array.isArray(项列表) ? 项列表 : [])) {
        const id = String((项 && (项.id || 项.名)) || '').trim();
        if (!/^[A-Za-z0-9_-]{1,24}$/.test(id)) {
            有问题.push({ id: id || '(空)', 说明: 'id 只能用字母数字下划线短横，1~24 个字符' });
            continue;
        }
        const 去 = String((项 && (项.去 || 项.路径 || 项.target)) || '').trim().replace(/^ofai:\/\//i, '');
        const 查 = await 校验目标(去);
        const 记录 = {
            id,
            标签: String((项 && 项.标签) || id).slice(0, 60),
            去,
            要看: Array.isArray(项 && 项.要看) ? 项.要看.map((x) => String(x)).slice(0, 6) : [],
            展示: String((项 && 项.展示) || ''),
        };
        表对象[id] = 记录;
        const 行 = {
            id,
            引用: '[[跳转:' + id + ']]',
            标签: 记录.标签,
            去,
            可解析: 查.可解析,
            说明: 查.说明,
        };
        if (查.可尝试) 行.可尝试 = 查.可尝试;
        已声明.push(行);
        if (查.可解析 === false) 有问题.push({ id, 说明: 查.说明 });
    }
    // 落库：声明跟着会话走，刷新回来还能展开
    try {
        const convId = (OFAI && OFAI.currentConversationId) || '';
        if (convId) {
            const conv = await getConversation(convId);
            if (conv) { conv.jumpDecl = 表对象; await putConversation(conv); }
        }
    } catch { /* 存不上也还能用：内存里那份还在 */ }
    return {
        已声明,
        有问题,
        用法: '正文里直接写 引用 那一列（例如 [[跳转:a1]]），渲染时会变成芯片。'
            + ' 有问题 里的条目现在点下去会落空，先改路径再引用。',
    };
}

/** 现在声明了哪些（排查用）。 */
export function 声明清单() {
    return Object.values(表());
}
