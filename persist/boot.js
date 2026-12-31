// 启动绑定 / 重载与恢复标记 / 导入导出
//
// 从 persist.js 整段搬出来的（原样搬运，没有改逻辑）。可变状态统一在 core.js 的 ST 里。

import { CHAT_STATE_NS, DEFAULT_SETTINGS, MODULE_NAME, OFAI, applySession, createEmptySession, getCtx, snapshotSession, currentConversationTitle } from '../src/state.js';
import { onBgHide } from '../src/bg-keepalive.js';
import { gunzipBytesIfNeeded } from '../src/gzip.js';
import { getCapabilities, extensionSettingsBag } from '../src/env.js';
import { normalizeRecommendedAgents } from '../src/recommended-agents.js';
import { cloneJson, guessMime, isProbablyTextMime, uid } from '../src/util.js';
import { WS_POLICY_PATH, applyWsPolicyObject, resetWsPolicyToTemplate, formatWsPolicyFile, templateWsPolicy } from '../src/ws-policy.js';
import { addLog, setStatus } from '../ui/log.js';
import { degradeLegacyHeavyFields, formatVolume, guardSettingsBeforeSave, guardSettingsRegression, noteSettingsBaseline, noteSettingsVolume, settingsVolumeState, stripRecommendedAgentSnapshots } from '../src/settings-guard.js';
import { blobToBase64 } from '../src/base64.js';

import { ST, OFAI_MAGIC, OFAI_VERSION, mem, openDb, withStore, storePut, replaceAllStores, readConversationRaw_ } from './core.js';
import { loadSettings, loadScrollProgress, runConvScrollSaveHook, noteRecent, seedChromeFromLegacySessionOnce, saveSettings, persistPointer, persistSession, listWorkspaces, getWorkspace, createWorkspace, restoreWorkspace, listConversations, getConversation, createConversation } from './settings.js';
import { listWorkspaceFiles, readWorkspaceFile, writeWorkspaceFile, loadWsPolicy, runActive, switchWorkspace, switchConversation, migrateFromChatStateOnce, defaultWorkspaceDisabled } from './files.js';

export async function bindWorkspaceFromSettings(opts) {
    // 仅供测试台：{ testSkipPointerCommit: true } 时不把"兜底的那条对话"写回设置。
    // 生产路径**永远不带这个参数**（callsite 都在下面）。它存在的原因是：
    // "指针被兜底改掉"是本函数的正常行为，但测试台要在同一个页面里反复摆不同场景，
    // 指针被改掉之后就没法再摆出"设置里指的是那条找不到的对话"这个前提了。
    const testSkipPointerCommit = !!(opts && opts.testSkipPointerCommit);
    let list = await listWorkspaces();
    // 正在跑的那一轮：绝不能把活状态换成"设置里记的那条对话"。
    // 账号同步、手动点「立即同步」都会走到这里，而 applySession 会把 workers 标成 interrupted、
    // 清掉队列、换掉 convHistory —— 正在跑的一轮会被这一下直接搞死。
    // 工作区已经就绪时这里本来就只是"回到上次那条"，运行中跳过没有任何损失。
    if (runActive() && OFAI.currentConversationId) {
        if (OFAI.viewConversation) return;   // 预览中也不用动：活状态本来就是对的
        return;
    }
    if (!list.length) {
        // 本地库这次没打开（内存模式）：建「默认工作区」等于往临时内存里造假数据 ——
        // 刷新就没了，而且下次库能打开时会和硬盘上真有的那些并存（实测刷新两下就冒出两个
        // 「默认工作区」）。宁可显式说"这次没打开"，让用户去「管理」里自己建。
        if (!OFAI.idbAvailable) {
            try { addLog('本地库这次没打开，先不建默认工作区', '需要的话点右上角「管理」新建一个；刷新页面会再试一次'); } catch { /* ignore */ }
            return;
        }
        if (ST.createdDefaultWorkspaceThisLoad) return;
        if (defaultWorkspaceDisabled()) {
            try { addLog('这次不自动建默认工作区', '调试开关 ofai:noDefaultWorkspace 还开着；点右上角「管理」可以自己建'); } catch { /* ignore */ }
            return;
        }
        // 账号同步开着、这一轮还没拉到清单：此刻的空可能是"还没下载完"。
        // 直接建就等于给账号里加一个空的「默认工作区」——用户那次 159 个就是这么来的。
        if (!ST.defaultWorkspaceFallbackPassed) {
            let syncOn = false;
            let pulled = true;
            try {
                const A = await import('../src/account-sync.js');
                syncOn = !!A.accountSyncEnabled();
                pulled = !syncOn || !!A.accountSyncPulledThisLoad();
            } catch { /* 同步模块起不来就当没开同步 */ }
            if (syncOn && !pulled) {
                if (!ST.defaultWorkspaceFallbackArmed) {
                    ST.defaultWorkspaceFallbackArmed = true;
                    try { addLog('还没拉到账号清单，先不建默认工作区', '10 秒后还是没有就自己建一个'); } catch { /* ignore */ }
                    setTimeout(() => {
                        ST.defaultWorkspaceFallbackPassed = true;
                        bindWorkspaceFromSettings().catch(() => { /* 兜底失败就等用户手点 */ });
                    }, 10000);
                }
                return;
            }
        }
        ST.createdDefaultWorkspaceThisLoad = true;
        const ws = await createWorkspace('默认工作区');
        const conv = await createConversation(ws.id, '新对话');
        ST.bindPointerMissing = false;   // 本机本来就是空的：不是"未找到对应条目"，见上面 (a)/(b) 的注释
        ST.missingResumePointer = '';
        OFAI.currentWorkspaceId = ws.id;
        OFAI.currentWorkspaceName = ws.name;
        // 换对话之前先把"上一条"的滚动进度收下来：renderConversation 会把 conv 清空重画，
        // 等到画完再读布局，读到的是新对话的（旧对话的进度就永久丢了）。
        // 用 hook 而不是在这里直接 import ui/conversation.js —— 那会形成 persist↔conversation 的环。
        runConvScrollSaveHook();
        OFAI.currentConversationId = conv.id;
        // 跳转胶囊的"先声明后引用"：声明表跟着会话走，渲染路径是同步的，
        // 所以绑会话时顺手搬到内存里（细节见 ui/jump/declare.js）。
        try { OFAI.jumpDecl = conv.jumpDecl || {}; } catch { /* 没有声明表就是空 */ }
        applySession(createEmptySession());
        seedChromeFromLegacySessionOnce(null);
        if (!testSkipPointerCommit) persistPointer();
        await noteRecent(conv);
        await loadWsPolicy(ws.id);
        return;
    }

    const wantWs = OFAI.settings.lastWorkspaceId;
    const ws = (wantWs && list.find((w) => w.id === wantWs)) || list[0];
    const convs = await listConversations(ws.id);
    const wantCv = OFAI.settings.lastConversationId;
    const 选中 = (wantCv && convs.find((c) => c.id === wantCv)) || convs[0] || await createConversation(ws.id, '新对话');
    // listConversations 现在只给元数据（正文不进内存，见那里的说明）。选中的这一条单独读全：
    // 一次只取一条，代价是这一条的体积，不是整个工作区。
    let conv = 选中;
    if (选中 && !选中.session) {
        try {
            // 只**裸读本机**这一条（readConversationRaw_ 不走按需拉取闸门）：
            // 启动绑定时绝不为一条占位记录去打服务器 —— 那是"打开页面就把正文全拉下来"的入口，
            // 也正是本插件当初要消灭的行为。本机没有正文就按空会话起（和改动前完全一致）。
            const raw = await readConversationRaw_(选中.id);
            if (raw && raw.session) conv = raw;
        } catch { /* 读不到就按空会话起（下面 applySession 会兜） */ }
    }
    // 只有**设置里确实指了一条**、而它在本机找不到时才算"找不到"：
    // 从来没打开过（wantCv 为空）不是"找不到"，那台机器是全新装的，没必要为它去拉服务器。
    ST.bindPointerMissing = !!wantCv && !convs.some((c) => c.id === wantCv);
    try { (globalThis.__ofaiBind = globalThis.__ofaiBind || []).push({ wantCv: String(wantCv), n: convs.length, ids: convs.map((c) => c.id).slice(0, 4), missing: ST.bindPointerMissing }); } catch { /* ignore */ }
    if (ST.bindPointerMissing) ST.missingResumePointer = String(wantCv);
    else if (wantCv) ST.missingResumePointer = '';   // 这条对话在本机找得到 → 锁存没有意义了
    OFAI.currentWorkspaceId = ws.id;
    OFAI.currentWorkspaceName = ws.name;
    runConvScrollSaveHook();
    OFAI.currentConversationId = conv.id;
    try { OFAI.jumpDecl = conv.jumpDecl || {}; } catch { /* 没有声明表就是空 */ }
    applySession(conv.session || createEmptySession());
    seedChromeFromLegacySessionOnce(conv.session);
    if (!testSkipPointerCommit) persistPointer();
    await noteRecent(conv);
    await loadWsPolicy(ws.id);
}

export function storageInfo() {
    if (!OFAI.storage) {
        OFAI.storage = { supported: false, persisted: false, usage: -1, quota: -1, checkedAt: 0, error: '' };
    }
    return OFAI.storage;
}

/**
 * 向浏览器申请"持久化存储"。
 *
 * 不申请的话，IndexedDB 属于 best-effort：磁盘紧张、长期不访问时浏览器有权把整个库
 * 直接清掉，而且不会通知页面 —— 用户看到的就是"工作区全没了"。申请一次即可，结果浏览器会记住。
 *
 * 但有个现实前提（实测）：**明文 http 且不是本机地址时，浏览器根本不暴露 navigator.storage**，
 * 于是这个能力压根不存在（`typeof navigator.storage === 'undefined'`）。
 * 所以这里要把"接口不存在"和"申请了但没批"分开记，界面上说法完全不同。
 * 想真正拿到保护：改成 https 访问，或者从酒馆所在的那台机器用 localhost 打开。
 */
export async function ensurePersistentStorage() {
    const info = storageInfo();
    info.checkedAt = Date.now();
    info.error = '';
    const s = (typeof navigator !== 'undefined' && navigator.storage) || null;
    if (!s || typeof s.persisted !== 'function' || typeof s.persist !== 'function') {
        info.supported = false;
        info.persisted = false;
        return info;
    }
    info.supported = true;
    try {
        info.persisted = !!(await s.persisted());
        // 已经拿到就不再问（重复调用不会重复弹窗，但没必要白跑）
        if (!info.persisted) info.persisted = !!(await s.persist());
    } catch (e) {
        info.persisted = false;
        info.error = String((e && e.message) || e || '');
    }
    return info;
}

/** 本页面所有存储的占用/配额。没有这个接口时 usage/quota 保持 -1（表示"问不到"，不是 0）。 */
export async function refreshStorageInfo() {
    const info = storageInfo();
    info.checkedAt = Date.now();
    const s = (typeof navigator !== 'undefined' && navigator.storage) || null;
    if (!s || typeof s.estimate !== 'function') {
        info.usage = -1;
        info.quota = -1;
        return info;
    }
    try {
        const est = await s.estimate();
        info.usage = Number(est && est.usage);
        info.quota = Number(est && est.quota);
        if (!Number.isFinite(info.usage)) info.usage = -1;
        if (!Number.isFinite(info.quota)) info.quota = -1;
    } catch {
        info.usage = -1;
        info.quota = -1;
    }
    return info;
}

/** 隐私模式（浏览器不让存，刷新即丢）——"重启即丢"的唯一判据。 */
export function isEphemeralStorage() {
    return !OFAI.idbAvailable;
}

/**
 * 启动时给网络那一步套一层时限：读账号备份慢/不应答时，界面不能跟着一起卡死。
 * 超时只是"这次没等到"，不是错误状态 —— 之后聚焦同步还会再试一次。
 */
export const BOOT_SYNC_TIMEOUT_MS = 20000;

export function withBootTimeout(promise, ms, label) {
    return new Promise((resolve, reject) => {
        let done = false;
        const timer = setTimeout(() => {
            if (done) return;
            done = true;
            reject(new Error(label + ' 超过 ' + Math.round(ms / 1000) + ' 秒没有回应'));
        }, ms);
        Promise.resolve(promise).then(
            (v) => { if (done) return; done = true; clearTimeout(timer); resolve(v); },
            (e) => { if (done) return; done = true; clearTimeout(timer); reject(e); },
        );
    });
}

export async function ensureWorkspaceReady() {
    const caps = getCapabilities();
    // 先问存储保护（和 IndexedDB 能不能打开无关，两种模式下都要有一条准确的说法）
    try { await ensurePersistentStorage(); } catch { /* 问不到就算了，不影响使用 */ }
    try {
        await openDb();
        OFAI.idbAvailable = true;
        OFAI.persistMode = 'indexedDB';
    } catch {
        OFAI.idbAvailable = false;
        OFAI.persistMode = caps.chatState ? 'memory+legacyHint' : 'memory';
    }

    await migrateFromChatStateOnce();

    // ⚠️ 顺序是**先本机、后账号**，而且账号那一步必须限时。
    // 原因：读账号备份是网络活，服务器那边不应答时这个 await 会**一直挂着**（不是抛错，
    // try/catch 接不住）。它挂住 = bindWorkspaceFromSettings 永远轮不到 = 界面上永远是
    // 「未选中工作区 · 0 条」，用户打了字也发不出去 —— 实测就是这样复现的。
    // 所以：先用手里的数据把工作区绑上（离线也能用），再去同步；同步回来再绑一次（幂等）。
    await bindWorkspaceFromSettings();

    try {
        const { reconcileAccount } = await import('../src/account-sync.js');
        await withBootTimeout(reconcileAccount(), BOOT_SYNC_TIMEOUT_MS, '读账号备份');
    } catch (e) {
        console.warn('[酒保] 账号同步', e);
        try { addLog('这次没能读完账号备份（照常用本机的）', (e && e.message) || String(e)); } catch { /* 日志写不上不影响启动 */ }
    }

    // 同步可能换了库、换了指针：再绑一次。已经在跑的那一轮由 bindWorkspaceFromSettings 自己挡住。
    try { await bindWorkspaceFromSettings(); } catch (e) { console.warn('[酒保] 重新绑定工作区失败', e); }

    // 滚动进度存在插件自己的库里（不进设置）。**必须在 bindWorkspaceFromSettings 之后读**：
    // 上面 reconcileAccount() → replaceAllStores() 会把 files store 整个换掉（同步是"先清后写"），
    // 现在才是这一轮启动里库最稳定的时刻。读不到就当没有进度，恢复流程会如实说"没有记录"。
    try { await loadScrollProgress(); } catch { /* 读不到不影响启动 */ }
}

/**
 * 刷新前把该落的都落下来，并留一张"恢复卡"给刷新后的自己。
 *
 * extra.keepUi  —— 要不要记一张**酒馆界面快照**（面板/抽屉/滚动位置），刷新后按它还原。默认记。
 * extra.continueWith —— 不为空时，刷新后会把这句当成一条用户消息发出去 ——
 *                       这就是"刷新后继续"：AI 的输出已经落进会话，界面也还原了，再把话头接上。
 */
export async function prepareReload(extra = {}) {
    await persistSession();
    const keepUi = extra.keepUi !== false;
    let ui = null;
    if (keepUi) {
        try {
            const mod = await import('../src/ui-snapshot.js');
            ui = mod.captureUiSnapshot();
        } catch (e) {
            // 记不下来不算失败：刷新照做，只是界面按酒馆默认来，恢复时会如实说出来
            console.warn('[酒保] 记界面快照失败', e);
        }
    }
    const resume = {
        at: Date.now(),
        workspaceId: OFAI.currentWorkspaceId,
        conversationId: OFAI.currentConversationId,
        sidebarOpen: OFAI.sidebarOpen,
        generatingWas: OFAI.isGenerating,
        keepUi,
        ui,
        continueWith: String(extra.continueWith || ''),
        note: '界面刷新后会话从工作区恢复；进行中的生成流和脚本不能续跑。',
    };
    OFAI.settings.lastWorkspaceId = OFAI.currentWorkspaceId;
    OFAI.settings.lastConversationId = OFAI.currentConversationId;
    saveSettings();
    // ⚠️ 恢复卡必须在 saveSettings() **之后**写。
    // saveSettings() 会把 extensionSettings[MODULE_NAME] **整个换成** {...OFAI.settings} ——
    // 在它之前写进去的 resume 会被一起换掉。
    // （这个顺序以前是反的，所以卡从来没落过盘，"刷新后恢复会话"这条链一直是哑的。实测确认。）
    const ctx = getCtx();
    const bag = extensionSettingsBag();
    if (!bag[MODULE_NAME]) bag[MODULE_NAME] = { ...OFAI.settings };
    bag[MODULE_NAME].resume = resume;
    if (typeof ctx.saveSettingsDebounced === 'function') ctx.saveSettingsDebounced();
    if (typeof ctx.saveSettings === 'function') {
        try { await ctx.saveSettings(); } catch { /* 防抖那次也够 */ }
    }
    return resume;
}

/**
 * 删恢复卡。**两张地方都要删**：存储袋里那份，和内存设置里那份。
 *
 * 为什么内存那份也必须删（这里原来只删了袋子，是个真 bug）：
 * `loadSettings()` 会把存储袋整个 `Object.assign` 进 `OFAI.settings` —— 包括 `resume`。
 * 而 `saveSettings()` 是反过来拿 `OFAI.settings` **整个覆盖**存储袋的。
 * 于是：删了袋子里的 resume → 立刻 saveSettings() → 内存里那份 resume 又被写回袋子里，
 * 卡**原地复活**。症状是"刷新后接着做"那张卡永远删不掉：每一次刷新都会再发一遍那句话。
 * （实测：harness_resume_pos 的 ⑨ 抓到 `clearResumeFlag()` 返回 true、袋子里 resume 却还在。）
 */
export function dropResumeFlagEverywhere() {
    let had = false;
    try {
        const stored = extensionSettingsBag()[MODULE_NAME];
        if (stored && stored.resume) { delete stored.resume; had = true; }
    } catch { /* 袋子读不到就只清内存那份 */ }
    if (OFAI.settings && OFAI.settings.resume) { delete OFAI.settings.resume; had = true; }
    return had;
}

export function consumeResumeFlag() {
    const resume = peekResumeFlag();
    if (!resume) return null;
    dropResumeFlagEverywhere();
    try { saveSettings(); } catch { /* ignore */ }
    return resume;
}

/** 只看一眼恢复卡，**不删**。 */
export function peekResumeFlag() {
    try {
        const bag = extensionSettingsBag();
        return bag[MODULE_NAME]?.resume || null;
    } catch { return null; }
}

/** 卡上的事真的做完了才删。 */
export function clearResumeFlag() {
    try {
        if (!dropResumeFlagEverywhere()) return false;
        saveSettings();
        return true;
    } catch { return false; }
}

/**
 * 刷新后的第一步：把会话接回来。
 *
 * 注意**这里不做界面还原** —— 还原要等酒馆自己把界面搭好（实测这台机器上它加载很慢），
 * 在这里等会把整个扩展的启动卡住。所以只把那张卡取出来交给调用方，
 * 由 index.js 在外层**不等**地去做（见 index.js 的 applyResumeUiIfAny）。
 */
export async function applyResumeIfAny() {
    // 用 peek 不用 consume：**卡要等界面还原和"接着做"都真的派下去了才删**。
    // 一读就删的话，标签页还在后台、或者中途出点岔子，这半截意图就永远丢了 ——
    // 而"刷新后继续"恰恰是最经不起丢意图的场合。
    const resume = peekResumeFlag();
    if (!resume) return null;
    if (resume.workspaceId) {
        try {
            await switchWorkspace(resume.workspaceId, resume.conversationId);
        } catch { /* keep current */ }
    }
    OFAI.workers.forEach((w) => {
        if (w.status === 'running') {
            w.status = 'interrupted';
            w.error = w.error || '整页刷新中断，进程不能续跑';
        }
    });
    OFAI.sidebarOpen = resume.sidebarOpen !== false;
    OFAI.settings.lastSidebarOpen = !!OFAI.sidebarOpen;
    // 恢复卡不放这里弹 —— 还原界面和"接着做"要等标签页真到前台才做，
    // 到那时候再一次性把"干了什么"告诉用户（见 index.js 的 applyResumeUiIfAny）。
    return resume;
}

export async function localRefresh(kind) {
    const ctx = getCtx();
    const k = String(kind || 'chat');
    if (k === 'chat' || k === 'messages') {
        if (typeof ctx.printMessages === 'function') {
            await ctx.printMessages();
            await afterWholeChatRedraw();
            return { ok: true, method: 'printMessages', note: '局部刷新 + 补发渲染事件（靠事件的美化会重跑）。' };
        }
        if (typeof ctx.reloadCurrentChat === 'function') {
            await ctx.reloadCurrentChat();
            await afterWholeChatRedraw();
            return { ok: true, method: 'reloadCurrentChat', note: '重载当前酒馆聊天数组（不是整页 reload）+ 补发渲染事件。' };
        }
        return { ok: false, error: '没有 printMessages / reloadCurrentChat。不要假装刷新成功。' };
    }
    if (k === 'worldinfo' || k === 'wi') {
        const fn = ctx.reloadWorldInfoEditor || ctx.reloadEditor;
        if (typeof fn === 'function') {
            await fn();
            return { ok: true, method: 'reloadWorldInfoEditor' };
        }
        return { ok: false, error: '没有世界书编辑器刷新函数。可改 library_write 后让用户自己看面板。' };
    }
    if (k === 'character' || k === 'card') {
        if (typeof ctx.printMessages === 'function') {
            await ctx.printMessages();
            await afterWholeChatRedraw();
        }
        return { ok: true, method: 'noop-or-print', note: '角色卡 DOM 刷新因 fork 而异；数据层写入不依赖打开面板。' };
    }
    return { ok: false, error: '未知局部刷新类型: ' + k };
}

/**
 * 整份聊天被拆了重画之后的收尾。
 *
 * `printMessages()` 只重跑预设正则、**不发任何事件**，所以酒馆助手那类
 * 「收到 MESSAGE_UPDATED 才把 ```html 代码块渲染成 iframe」的美化不会重跑，
 * 现场就是「刷新一下，选项栏变成裸露的 HTML 源码」，而且不会自愈。
 * 补发一次每一层的渲染事件即可（跟手动编辑保存走的是同一条路）。
 */
export async function afterWholeChatRedraw() {
    try {
        const { emitAllFloorsRendered } = await import('../src/chat-ops.js');
        return await emitAllFloorsRendered();
    } catch (e) {
        // 补不上只是美化不回来，不该让刷新本身报失败
        console.warn('[酒保] 补发渲染事件失败', e);
        return 0;
    }
}

export function exportSessionBlob() {
    return exportWorkspaceBlob();
}

export async function exportWorkspaceBlob() {
    const ws = await getWorkspace(OFAI.currentWorkspaceId);
    // 会话列表中的远端占位记录不带正文；导出必须逐条过 getConversation 的按需取回闸门。
    // 取不回来就中止整份导出，不能用 createEmptySession 给用户一个看似成功的空对话。
    const convs = await listConversations(OFAI.currentWorkspaceId, { withBodies: true });
    const fullConvs = [];
    for (const c of convs) {
        let full = null;
        try {
            full = await getConversation(c.id);
        } catch (e) {
            const why = String((e && e.message) || e || '未知错误').slice(0, 240);
            throw new Error('导出中止：会话「' + String(c.title || c.id || '未命名') + '」的正文还没取回本机（' + why + '）。没有生成不完整的导出文件。');
        }
        if (!full || full.session == null || typeof full.session !== 'object') {
            throw new Error('导出中止：会话「' + String(c.title || c.id || '未命名') + '」没有可用的正文记录。没有生成不完整的导出文件。');
        }
        fullConvs.push(full);
    }
    // 服务器索引只列已上传的文件。刚在本地写入、还没进索引的文件也必须导出，否则备份会漏件。
    // 两份清单按路径取并集：远端独有项照旧导出（正文由 readWorkspaceFile 按需取回），
    // 本地项覆盖同路径的索引元数据；两边都没有的路径不存在这里，不会被臆造。
    const byPath = new Map();
    for (const m of await listWorkspaceFiles(OFAI.currentWorkspaceId)) byPath.set(String(m.path || ''), m);
    for (const m of await listWorkspaceFiles(OFAI.currentWorkspaceId, undefined, { localOnly: true })) {
        byPath.set(String(m.path || ''), m);
    }
    byPath.delete('');
    const files = [];
    for (const meta of [...byPath.values()].sort((a, b) => String(a.path).localeCompare(String(b.path)))) {
        const rec = await readWorkspaceFile(OFAI.currentWorkspaceId, meta.path);
        if (!rec) {
            throw new Error('导出中止：文件「' + String(meta.path || '') + '」读取不到正文，没有生成缺件的导出文件。');
        }
        const item = { path: rec.path, mime: rec.mime, size: rec.size };
        if (typeof rec.text === 'string') item.text = rec.text;
        else if (rec.blob && typeof rec.blob.arrayBuffer === 'function') item.base64 = await blobToBase64(rec.blob);
        else throw new Error('导出中止：文件「' + String(rec.path || meta.path || '') + '」没有可读取的正文，没有生成缺件的导出文件。');
        files.push(item);
    }
    const pack = {
        magic: OFAI_MAGIC,
        version: OFAI_VERSION,
        kind: 'workspace',
        // `id` 一定要进文件：模板/脚本里写死的是工作区 id，导出再导入换了 id 就等于把它们
        // 全指向一个不存在的工作区。老文件没有这个字段，导入侧按"没有 id"处理（新建）。
        // 格式版本号就是上面那个 `version`（2 = 没有 id，3 = 带 id）。
        workspace: { id: ws?.id || '', name: ws?.name || '工作区' },
        conversations: fullConvs.map((c) => ({
            title: c.title,
            session: c.session,
        })),
        files,
    };
    const text = JSON.stringify(pack);
    const filename = 'outfield-ai-' + (ws?.name || 'workspace').replace(/[\\/:*?"<>|]/g, '_') + '.ofai';
    downloadText(text, filename);
}

export function downloadText(text, filename) {
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.dataset.ofaiLocal = '1';
    a.click();
    URL.revokeObjectURL(url);
}

export function parseOfaiText(text) {
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch (e) {
        throw new Error('不是有效的 .ofai 文件');
    }
    if (!parsed || parsed.magic !== OFAI_MAGIC) {
        throw new Error('文件头无效');
    }
    if (Number(parsed.version) > OFAI_VERSION) {
        throw new Error('备份格式版本过新。升级酒保后重新导入。');
    }
    return parsed;
}

export async function importSessionPayload(payload) {
    applySession(payload);
    await persistSession();
}

export async function importOfaiObject(parsed, { merge } = {}) {
    if (parsed.kind === 'workspace' || parsed.conversations || parsed.files) {
        const name = parsed.workspace?.name || '导入的工作区';
        // ── 往哪个工作区落 ─────────────────────────────────────────────────────────
        // 四条路，**每条都记日志**（用户排查时能一眼看出走的是哪条）：
        //   ① 调用方要求合并（merge）    ⇒ 落到当前工作区（老行为，一字未改）；
        //   ② 文件里有 id、本机**没有**   ⇒ 用这个 id 恢复（模板里写死的 id 仍有效）；
        //   ③ 文件里有 id、本机**已经有** ⇒ **不静默覆盖**：退回与 ① 完全同一条合并路；
        //   ④ 文件里没有 id（老格式）     ⇒ 新建（老行为），日志里说明为什么没恢复。
        // ② 是本轮改动；③ 复用 ① 那条路（同一份合并循环，不另写一套合并）。
        const fileWsId = String(parsed.workspace?.id || '').trim();
        const convIdArg = (merge && OFAI.currentWorkspaceId) ? String(OFAI.currentWorkspaceId) : fileWsId;
        let mergeInto = merge && OFAI.currentWorkspaceId
            ? await getWorkspace(OFAI.currentWorkspaceId)
            : null;
        let ws;
        let importingIntoExisting = false;
        // 文件里有 id、但本机已经有这个 id ⇒ 不静默覆盖别人的数据：按合并处理（不新建工作区）。
        // `__ofaiImportNoId` 是测试台的反向控制（**生产代码永不设置**）：把它拨过去就退回
        // "完全不管 id、一律新建"的老行为 —— 用来证明下面那条"按 id 恢复"的断言真的在盯 id。
        if (mergeInto) {
            addLog('导入：按合并处理（调用方要求合并）', { workspace: mergeInto.id });
            ws = mergeInto;
            importingIntoExisting = true;
        } else if (fileWsId && !globalThis.__ofaiImportNoId) {
            const existing = (await listWorkspaces()).find((w) => w && String(w.id) === fileWsId);
            if (existing) {
                // 本机已经有这个 id：按合并导入到这个工作区。会话另建 id 后追加；
                // 文件逐路径检查，本机已有同名文件就保留本机版本，不原地覆盖。
                addLog('导入：工作区 id 已存在，按合并处理（不新建、不覆盖原有数据）',
                    { workspace: fileWsId, name: existing.name });
                ws = existing;
                importingIntoExisting = true;
            } else {
                addLog('导入：按文件里的工作区 id 恢复', { workspace: fileWsId, name });
                ws = await restoreWorkspace(fileWsId, name);
            }
        } else {
            // 落到这条的是两件事：老格式（文件里确实没有 id），以及测试台那个反向控制
            // （有 id 但被故意忽略）。两者的日志**分开写** —— 反向档下如果照旧打印
            // "文件里没有工作区 id"，排查的人会被这条假话带偏（文件里明明有）。
            addLog(fileWsId
                ? '导入：忽略文件里的工作区 id（反向控制已置位），新建一个工作区'
                : '导入：文件里没有工作区 id（老格式），新建一个工作区', { name });
            ws = await createWorkspace(name);
        }
        const convs = parsed.conversations || (parsed.payload ? [{ title: '导入的对话', session: parsed.payload }] : []);
        let lastConv = null;
        let importedConversations = 0;
        for (const c of convs) {
            lastConv = await createConversation(ws.id, c.title || '导入的对话');
            lastConv.session = c.session || createEmptySession();
            if (OFAI.idbAvailable) {
                await withStore('conversations', 'readwrite', (store) => { storePut(store, lastConv); });
            } else {
                mem.conversations.set(lastConv.id, lastConv);
            }
            importedConversations += 1;
        }
        let importedFiles = 0;
        const preservedFiles = [];
        for (const f of parsed.files || []) {
            const fpath = String(f.path || '');
            if (importingIntoExisting && fpath) {
                // 即使索引是旧的也要查实际记录：刚写的本地新版可能还不在服务器清单里。
                // 取正文失败会抛错并中止，不会把「不知道有没有」当成「不存在」后覆盖。
                const existingFile = await readWorkspaceFile(ws.id, fpath);
                if (existingFile) {
                    preservedFiles.push(fpath);
                    continue;
                }
            }
            if (f.text != null) await writeWorkspaceFile(ws.id, f.path, f.text, f.mime);
            else if (f.base64) {
                const bin = Uint8Array.from(atob(f.base64), (ch) => ch.charCodeAt(0));
                await writeWorkspaceFile(ws.id, f.path, new Blob([bin], { type: f.mime || guessMime(f.path) }), f.mime);
            }
            importedFiles += 1;
        }
        if (preservedFiles.length) {
            addLog('导入：保留本机同名文件，未覆盖（' + preservedFiles.length + ' 个）', {
                workspace: ws.id,
                files: preservedFiles,
            });
        }
        // 判据用"这次是不是落在一个**已经存在**的工作区里"（convIdArg 只有这条路才有值），
        // 而不是原来的 `!merge`：③ 那条路是"id 撞了 ⇒ 合并"，它同样不该去 switchWorkspace
        // （那个 id 已经在当前工作区的位置上，切过去只会把用户眼前这份会话换掉）。
        if (!convIdArg) await switchWorkspace(ws.id, lastConv?.id);
        else if (lastConv) await switchConversation(lastConv.id);
        return {
            workspace: ws,
            importedConversations,
            importedFiles,
            preservedFiles,
        };
    }
    if (parsed.payload && typeof parsed.payload === 'object') {
        applySession(parsed.payload);
        await persistSession();
        return { conversation: true };
    }
    throw new Error('文件内容为空');
}

export function pickOfaiFile() {
    return new Promise((resolve, reject) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.ofai,application/json';
        input.onchange = async () => {
            const file = input.files && input.files[0];
            if (!file) {
                resolve(null);
                return;
            }
            try {
                resolve(await file.text());
            } catch (e) {
                reject(e);
            }
        };
        input.click();
    });
}

export async function importFromUserFile() {
    const text = await pickOfaiFile();
    if (!text) return false;
    const parsed = parseOfaiText(text);
    // 把导入结果交给界面：有同名冲突时提示保留了本机版本，不能只弹一句无条件的成功。
    return await importOfaiObject(parsed);
}

export async function copySessionToBranch() {
    /* 酒保已与酒馆分支解耦，不再拷贝会话。 */
}
