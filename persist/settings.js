// 设置 / 最近对话 / 恢复位置 / 滚动进度 / 会话持久化 / 工作区与对话 CRUD
//
// 从 persist.js 整段搬出来的（原样搬运，没有改逻辑）。可变状态统一在 core.js 的 ST 里。

import { runForConv } from '../src/runs.js';
import { accountLocalKey } from '../src/account-scope.js';
import { CHAT_STATE_NS, DEFAULT_SETTINGS, MODULE_NAME, OFAI, ONBOARDING_REV, applySession, createEmptySession, getCtx, snapshotSession, toast, currentConversationTitle } from '../src/state.js';
import { onBgHide } from '../src/bg-keepalive.js';
import { gunzipBytesIfNeeded } from '../src/gzip.js';
import { getCapabilities, extensionSettingsBag } from '../src/env.js';
import { normalizeRecommendedAgents } from '../src/recommended-agents.js';
import { cloneJson, guessMime, isProbablyTextMime, uid } from '../src/util.js';
import { normalizeConversationMeta, normalizeTitleSource, recoveredConversationTitle, recoveredConversationUpdatedAt } from '../src/conversation-meta.js';
import { WS_POLICY_PATH, applyWsPolicyObject, resetWsPolicyToTemplate, formatWsPolicyFile, templateWsPolicy } from '../src/ws-policy.js';
import { addLog, setStatus } from '../ui/log.js';
import { degradeLegacyHeavyFields, formatVolume, guardSettingsBeforeSave, guardSettingsRegression, noteSettingsBaseline, noteSettingsVolume, settingsVolumeState, stripRecommendedAgentSnapshots } from '../src/settings-guard.js';

import { ST, setSyncStatus, SAVE_DEBOUNCE_MS, SCROLL_WS_ID, SCROLL_PATH, mem, idbRequest, openDb, withStore, memFileKey, isPlaceholderRecord, fileEntityKey, takeSeq, stampSeq, entityRevOf, recordTombstones, forgetPlaceholder, reconcileSyncMeta, storePut, ensureEntityBody, fetchPlaceholderBody, readWorkspaceRaw_, afterMutate, afterWorkspaceMutate, replaceAllStores, degradeLegacyLargeFields } from './core.js';
import { createLocalDraft, localDraftOf, localDraftSnapshot, isLocalDraft, listLocalDrafts, listAllLocalDrafts, updateLocalDraft, dropLocalDraft, dropLocalDraftsForWorkspace } from './drafts.js';
import { listWorkspaceFiles, readWorkspaceFile, writeWorkspaceFile, deleteWorkspaceFile, runActive } from './files.js';
import { bindWorkspaceFromSettings, ensureWorkspaceReady, importOfaiObject } from './boot.js';

export function loadSettings() {
    const ctx = getCtx();
    const bag = ctx.extensionSettings || (ctx.extensionSettings = {});
    // 这一格是不是**本来就有**（而不是下面那一行现捏的默认值）。
    // 现捏出来的那份绝不能当"保存的对照基线"，否则就等于拿默认值给自己背书。
    const hadStored = !!(bag[MODULE_NAME] && typeof bag[MODULE_NAME] === 'object');
    // ⚠️ 2026-11-21 事故的根：这个扩展的 init 跑在酒馆把设置读进来**之前**（jQuery ready 先到），
    // 于是 bag 是空的 → 这里现捏一份出厂值塞回 bag → 紧跟其后的 syncChannels() 一存盘，
    // 用户那 64 项设置（推荐子 agent、主题、并发、上限、上下文裁剪…）就被 53 项出厂值顶掉了。
    // 现在的规矩：**没确认过酒馆到底有没有给我们存过东西，就不要动内存、更不要写盘**。
    if (!hadStored && ST.settingsStoreUnconfirmed) {
        OFAI.settingsPending = true;
        return;
    }
    if (!bag[MODULE_NAME]) {
        bag[MODULE_NAME] = {
            ...OFAI.settings,
                    searchProviders: [...(OFAI.settings.searchProviders || [])],
            scriptRuntimes: cloneJson(OFAI.settings.scriptRuntimes || []),
            autoApplyRegions: { ...(OFAI.settings.autoApplyRegions || {}) },
        };
    }
    const stored = bag[MODULE_NAME];
    let onboardMigrated = false;
    if (stored && typeof stored === 'object') {
        Object.assign(OFAI.settings, stored);
        // 新手指引只给真正的新安装。旧版存档先天没有这个键：直接记为已看过，不打扰升级用户；
        // 新安装的出厂对象自带 0，所以能正常进入引导。用户开始引导但中途刷新时 0 已存在，仍会续上。
        if (!Object.prototype.hasOwnProperty.call(stored, 'onboardingShownRev')) {
            OFAI.settings.onboardingShownRev = ONBOARDING_REV;
            onboardMigrated = true;
        }
        if (!Array.isArray(OFAI.settings.searchProviders)) OFAI.settings.searchProviders = [];
        if (!Array.isArray(OFAI.settings.scriptRuntimes) || !OFAI.settings.scriptRuntimes.length) {
            OFAI.settings.scriptRuntimes = cloneJson(DEFAULT_RUNTIMES);
        }
        if (!OFAI.settings.wsPolicyTemplate || typeof OFAI.settings.wsPolicyTemplate !== 'object') {
            OFAI.settings.wsPolicyTemplate = cloneJson(templateWsPolicy());
        }
        const neededRegionMigrate = !stored.autoApplyRegions;
        ensureAutoApplyRegions(OFAI.settings);
        // ── 老存档里可能还躺着"大块内容"：必须在设置进内存的**第一步**摘掉 ──────────
        // 两个来源：
        //   ① 老版本把整份工作区 + 全部对话副本写进 accountSyncLastLocalBackup
        //      （真机实测 70.13MB，就是 2026-10-03 那次堆爆的元凶）；
        //   ② 老版本把滚动进度存在 settings.convScroll 里（现在改存插件自己的库）。
        // 摘的时候**保留一个极小指针**：不写回去、也不假装数据还在。
        // 这里**不能**抛错、不能崩 —— 老存档是用户的既有事实，插件要能把它洗干净再继续用。
        const strippedFields = degradeLegacyLargeFields(OFAI.settings);
        // 上面这一步里，推荐子agent 行上的连接快照可能被摘掉了。摘完必须**落盘一次**，
        // 否则内存里干净了、设置袋里那份还在：下一次启动还要再洗一遍，而这一轮里任何一次
        // saveSettings() 之前它都还躺在设置里（还会跟着账号同步传出去）。
        // 判据用"这一步摘掉了什么"而不是"设置还大不大"：老存档里那种行摘完可能只剩几百字节，
        // 按体积是看不出来的。
        const agentSnapsStripped = strippedFields.some((r) => r.kind === 'agentSnapshot');
        // 滚动进度：老存档里这张表长在 settings 上（键名 convScroll），必须在**这一步**接管走 ——
        // 不能等"第一次滚动时懒接管"：那之前只要发生一次 saveSettings()（侧栏偏好、最近对话
        // 都会触发），这张表就又跟着设置写回去了（实测：bag 里始终留着 convScroll）。
        // 接管 = 内容进内存表 + 字段从设置里删掉；库里那份权威数据由 ensureWorkspaceReady()
        // 在读完 IndexedDB 之后再拉（那时才知道库能不能用）。
        takeOverLegacyScrollFromSettings();
        // 最近对话表：形状必须现在就规整（见 recentList 的注释）。
        const recentBefore = JSON.stringify(OFAI.settings.recentConversations || null);
        recentList();
        const tablesChanged = recentBefore !== JSON.stringify(OFAI.settings.recentConversations);
        // 推荐子agent：也在这里规整一次并落盘。
        // 为什么必须在"进内存的第一步"做（不能等设置面板打开）：id 要**稳定**，
        // 而稳定 id 是从这一行内容算出来的（见 recommended-agents.js 的 stableIdFrom）。
        // 手改过设置、或老存档里 id 写坏时，只有落盘一次才能让"读多少次都一样"这件事成立。
        const agentsBefore = JSON.stringify(Array.isArray(OFAI.settings.recommendedAgents) ? OFAI.settings.recommendedAgents : null);
        OFAI.settings.recommendedAgents = normalizeRecommendedAgents(OFAI.settings.recommendedAgents);
        const agentsChanged = agentsBefore !== JSON.stringify(OFAI.settings.recommendedAgents);
        const volume = noteSettingsVolume(OFAI.settings, { context: 'loadSettings' });
        // 记下"这次真正读到的设置"：之后任何一次写盘都要拿它对照，
        // 免得某一次把内存里的出厂值当成用户设置写回去（2026-11-21 事故）。
        if (hadStored) {
            ST.settingsStoreUnconfirmed = false;
            OFAI.settingsPending = false;
            noteSettingsBaseline(OFAI.settings);
        }
        if (volume.over) {
            try { addLog('插件设置体积偏大（' + formatVolume(volume.report) + '）', 'loadSettings'); } catch { /* ignore */ }
        }
        // 历史迁移标记：当年用它把「完成后让主对话接着说」翻成开；那个开关已经删了（行为恒定），
        // 这里只把标记补上，免得每次加载都当成"还没迁移过"。
        if (!OFAI.settings.subagentUxV1) OFAI.settings.subagentUxV1 = true;
        if (neededRegionMigrate) {
            try { saveSettings(); } catch { /* ignore */ }
        } else if (tablesChanged) {
            try { saveSettings(); } catch { /* ignore */ }
        } else if (agentsChanged) {
            try { saveSettings(); } catch { /* ignore */ }
        } else if (agentSnapsStripped) {
            // 快照是**这一步**才摘掉的，而 agentsBefore 是在摘掉之后才量的 ——
            // 所以上面 agentsChanged 看不见这件事，必须单独有一条（不然洗完了却没落盘）。
            try { saveSettings(); } catch { /* ignore */ }
        } else if (onboardMigrated) {
            try { saveSettings(); } catch { /* ignore */ }
        }
        applyChromePrefsFromSettings();
        ST.chromeSeedPending = stored && !Object.prototype.hasOwnProperty.call(stored, 'sidebarWidth');
        return;
    }
    try {
        const legacy = localStorage.getItem('ofai_settings_v2') || localStorage.getItem('ofai_settings');
        if (legacy) {
            const parsed = JSON.parse(legacy);
            Object.assign(OFAI.settings, parsed);
            if (!Object.prototype.hasOwnProperty.call(parsed, 'onboardingShownRev')) OFAI.settings.onboardingShownRev = ONBOARDING_REV;
            ensureAutoApplyRegions(OFAI.settings);
            ST.settingsStoreUnconfirmed = false;
            OFAI.settingsPending = false;
            noteSettingsBaseline(OFAI.settings);
            applyChromePrefsFromSettings();
            ST.chromeSeedPending = !Object.prototype.hasOwnProperty.call(parsed, 'sidebarWidth');
            saveSettings();
        }
    } catch (e) {
        console.warn('[酒保] 读取旧设置失败', e);
    }
}

// 宿主明确发过“设置已经载入”的信号才算数；单纯的计时器到点只说明我们等了多久，
// 不能证明酒馆已经交出了完整存档。每次页面加载重新从 false 开始。
let hostSettingsLoaded = false;

/**
 * 启动顺序兜底：酒馆的设置有可能比我们晚到（2026-11-21 事故）。
 * 设置条目已经在了就正常读；条目不在时，只有宿主信号 / 无可观察事件时的兼容兜底
 * 才能认定“真的没有，是全新安装”。网络/设备慢导致宿主还没交存档，不是新安装证据。
 * **在确认之前 saveSettings() 一律不写盘。**
 * @param {{hostReady?:boolean}} [opts] hostReady=true 仅由宿主的设置加载完成事件调用。
 * @returns {{stored:boolean,pending?:boolean}} stored=true 表示读到了真设置；pending=true 表示继续等。
 */
export function confirmSettingsStore(opts = {}) {
    try {
        if (opts && opts.hostReady === true) hostSettingsLoaded = true;
        const ctx = getCtx();
        const bag = ctx.extensionSettings || {};
        const has = !!(bag[MODULE_NAME] && typeof bag[MODULE_NAME] === 'object');
        if (has) {
            loadSettings();
            return { stored: true };
        }
        // 设置系统尚未确认就绪：保持 pending，绝不能把“暂时没看到”当“从没存过”。
        if (!hostSettingsLoaded) return { stored: false, pending: true };
        // 宿主已确认设置载入完成且确实没有这个扩展的存档：全新安装，用出厂值建一段。
        ST.settingsStoreUnconfirmed = false;
        OFAI.settingsPending = false;
        loadSettings();
        return { stored: false };
    } catch {
        return { stored: false };
    }
}

// 自动应用区域的规整。默认表只有一份（state.js 的 DEFAULT_SETTINGS.autoApplyRegions），
// 这里不再自己抄一遍，也不再读已经废弃的 autoApplyMode —— OFAI.settings 永远带着
// autoApplyRegions（由 DEFAULT_SETTINGS 提供），所以"从旧模式推区域"那条分支本来就走不到。
export function ensureAutoApplyRegions(settings) {
    if (!settings || typeof settings !== 'object') return;
    const base = DEFAULT_SETTINGS.autoApplyRegions;
    const raw = settings.autoApplyRegions;
    if (raw && typeof raw === 'object') {
        const next = { ...base };
        Object.keys(base).forEach((k) => { if (raw[k] != null) next[k] = !!raw[k]; });
        settings.autoApplyRegions = next;
        return;
    }
    settings.autoApplyRegions = { ...base };
}

export const DEFAULT_RUNTIMES = [
    { id: 'iframe-js', language: 'javascript', kind: 'iframe-js', aliases: ['js'] },
];

export function clampSidebarWidth(n) {
    const w = Number(n);
    return w > 0 ? Math.max(300, Math.min(800, w)) : 440;
}

// ── 最近用过的对话 + 对话区滚动进度 ────────────────────────────────────────
// 两张"每换一次对话就多一条"的小表，都要有上限：不做上限的话设置/存储会随着用久了无限涨。
export const RECENT_CONV_MAX = 10;      // 最近对话列表上限：用户点名"差不多 10 个"
export const CONV_SCROLL_MAX = 40;      // 滚动进度上限：比 10 多留一些，切回去也还能恢复

// 长字符串一律截断，避免一条畸形记录把设置撑大。
export const CONV_NAME_MAX = 60;
export const CONV_ID_MAX = 80;

export function cleanConvId(id) {
    const s = String(id == null ? '' : id).trim();
    return s && s.length <= CONV_ID_MAX ? s : '';
}

export function cleanConvName(name) {
    const s = String(name == null ? '' : name).replace(/\s+/g, ' ').trim();
    return s.slice(0, CONV_NAME_MAX);
}

/**
 * 把从设置里读回来的 recentConversations 规整成 [{id,name,at}]。
 *
 * 规则：只认有 id 的条目；**按 id 去重**（保留列表里靠前的那条，靠前=更近）；
 * 名字只是提示，允许为空/重复；超过上限的从尾部丢。
 * ⚠️ 全程**不按名字去重** —— 名字会重复（两条对话第一句一样），拿名字当身份会丢对话。
 */
export function normalizeRecentConversations(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    const seen = new Set();
    for (const item of raw) {
        if (!item || typeof item !== 'object') continue;
        const id = cleanConvId(item.id);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        out.push({ id, name: cleanConvName(item.name), at: Number(item.at) || 0 });
        if (out.length >= RECENT_CONV_MAX) break;
    }
    return out;
}

/** 当前这份"最近用过"的数组（缺失就地补一个空数组，返回的就是 settings 里那一份，改它即改设置）。 */
export function recentList() {
    OFAI.settings.recentConversations = normalizeRecentConversations(OFAI.settings.recentConversations);
    return OFAI.settings.recentConversations;
}

/**
 * 记下"这条对话刚被用过"。
 *
 * 只改内存 + 走既有的 saveSettings()（酒馆自己的 saveSettingsDebounced 再合并落盘），
 * **不自己写存储、不自己发请求**：这条通道就是 sidebarWidth / fileTreeShowHidden 走的那条。
 *
 * 已经在列表里的**更新（挪到最前 + 刷新名字/时间），不重复添加**。
 * 上层已经把对话切成功了才调它 —— 这里不校验对话是否存在，校验是 loadSettings 的活。
 */
export function noteRecentConversation(id, name) {
    const cid = cleanConvId(id);
    if (!cid) return null;
    // 测试台反向对照（生产永不设置）：
    //   limit=false → 装回"不裁上限、一直追加"的旧行为
    //   keepName   → 装回"名字只记第一次、以后不刷新"的旧行为
    const off = globalThis.__ofaiBreak || {};
    const list = recentList();
    const at = Date.now();
    const label = cleanConvName(name);
    const prev = list.find((e) => e.id === cid);
    // 名字没给就沿用上次记的（比如切对话那一刻标题还没算出来）
    const finalName = off.keepName
        ? ((prev && prev.name) || label)
        : (label || (prev && prev.name) || '');
    const kept = list.filter((e) => e.id !== cid);
    kept.unshift({ id: cid, name: finalName, at });
    // 上限在这里裁：连续切 20 条只留 10 条，**最旧的真的被丢掉**，不是"不新增"。
    OFAI.settings.recentConversations = off.limit === false
        ? kept
        : kept.slice(0, RECENT_CONV_MAX);
    try { saveSettings(); } catch { /* 存不下不影响这次切换 */ }
    return OFAI.settings.recentConversations;
}

/** 只把已经在最近列表里的那条名字更新掉；不新增、不改变它原来的先后次序和时间。 */
export function updateRecentConversationName(id, name) {
    const cid = cleanConvId(id);
    const label = cleanConvName(name);
    if (!cid || !label) return false;
    const list = recentList();
    const i = list.findIndex((e) => e.id === cid);
    if (i < 0 || list[i].name === label) return false;
    // recentList 返回的就是 settings 里那一份；整项替换成新对象，别改到别处仍拿着的旧副本。
    list[i] = { ...list[i], name: label };
    try { saveSettings(); } catch { /* 存不下不影响名字本身 */ }
    return true;
}

/** 最近列表里这条对话的名字（只用来拼给用户看的话；找不到返回 ''）。 */
export function recentConversationName(id) {
    const cid = cleanConvId(id);
    if (!cid) return '';
    const hit = recentList().find((e) => e.id === cid);
    return (hit && hit.name) || '';
}

/** 最近列表本身（只读副本，测试台/界面文案用）。 */
export function listRecentConversations() {
    return recentList().map((e) => ({ ...e }));
}

/** "「名字」"或"（名字没记下来）"——日志/提示里统一这么称呼一条对话。 */
export function convLabel(name) {
    return name ? ('「' + name + '」') : '（这条对话的名字没记下来）';
}

/**
 * 恢复不了就"从服务器拉一次"这件事的整体超时。
 *
 * 为什么必须有：拉取走的是 fetch，而 fetch **本身没有超时**。网络卡住（不是快速失败，
 * 而是连接建立后一直不回）时 await 会一直挂着 —— 而这个 await 在启动路径上，
 * 整页就此卡死，用户看到的是"插件打不开、侧栏出不来"，比"进度没恢复"严重得多。
 * 15 秒是"够慢网络把一份备份拉回来"和"不能再等"之间的折中；超时只影响**恢复兜底**这一条路，
 * 不影响账号同步自己那套（那套本来就在后台跑）。
 */
export const RECOVERY_PULL_TIMEOUT_MS = 15000;

/**
 * 判断某个对话的滚动进度"能不能用"，以及不能用时该怎么办。
 *
 * ⚠️ 存的是**距底部**的像素（bottom = scrollHeight - scrollTop - clientHeight），不是距顶部：
 *   · 聊天区是"越往下越新"，用户心里的位置是"离最新那条还差多少"；
 *   · 距顶部会被**后面追加的内容**整段平移 —— 浮窗/日志补一行、上面某条消息里的图片
 *     加载完长高 200px，同一个 scrollTop 指的就是完全不同的地方了；
 *   · 距底部不受"上方内容长高"影响，也与"内容总高"无关，换设备/换字号后仍落在同一句话附近。
 * 代价：如果**这次会话上方**多出/少掉内容（撤回、同步合并），距底部的语义会偏。
 * 这是可接受的取舍：那种情况下"停在底部附近"本来就是更合理的结果。
 *
 * 返回 { mode, target, reason }：
 *   mode='clamp' —— 直接用 target（已经钳到当前有效范围内）
 *   mode='pull'  —— 数字明显对不上，先去服务器拉一次再试
 *   mode='none'  —— 没有记录，什么都不做
 */
export function resolveConvScrollPlan(record, cur) {
    if (!record) return { mode: 'none', target: 0, reason: '没有这条对话的进度记录' };
    const bottom = Number(record.bottom);
    const curMax = Math.max(0, Number(cur && cur.max) || 0);
    if (!Number.isFinite(bottom) || bottom < 0) {
        return { mode: 'none', target: 0, reason: '记录里的数字不是有效值' };
    }
    if (bottom <= curMax + CONV_SCROLL_TRIM_PX) {
        // 在有效范围内：直接用（留 4px 容差，布局取整/滚动条宽度变化都会有一两像素出入）
        return { mode: 'clamp', target: bottom, reason: '记录有效' };
    }
    // 位置超出当前可滚动范围。两种可能，必须分开：
    //   ① 本机这份内容**比记录时短**（楼层少了）→ 数字对不上是"内容真缺"，去服务器拉一次；
    //   ② 只是布局变了（折叠块开合、代码块换行、图片加载完）→ 同一个位置轻易差出几百像素，
    //      这时去拉服务器纯属滥用网络 —— 钳到有效范围就够了。
    // 判据用**条数**而不是"高度差多少"：条数不受渲染方式影响，是"内容有没有少"的硬证据。
    const recordedMsgs = Number(record.msgs);
    const localMsgs = Number(cur && cur.msgs);
    if (Number.isFinite(recordedMsgs) && recordedMsgs > 0 && Number.isFinite(localMsgs) && localMsgs < recordedMsgs) {
        return {
            mode: 'pull',
            target: 0,
            reason: '记录时这条对话有 ' + recordedMsgs + ' 条，本机现在只有 ' + localMsgs + ' 条'
                + '（位置 ' + bottom + 'px 也超出了当前的 ' + curMax + 'px），本机这份短了',
        };
    }
    const clamped = Math.min(bottom, curMax);
    return {
        mode: 'clamp',
        target: clamped,
        reason: '记录的位置超出可滚动范围（记 ' + bottom + 'px / 现在最多 ' + curMax + 'px），'
            + '但条数对得上，按"布局变了"处理，钳到 ' + clamped + 'px',
    };
}

/** 恢复进度的结果，诊断/测试台用（也决定要不要提示用户）。 */
export const OFAI_RESUME_POS = {
    at: 0, reason: '', missingConversation: false, progressBad: false,
    pulled: false, resolved: false, restored: false, found: false,
    pullReason: '', pullDetail: '', error: '',
    // 这一轮启动里"因为恢复不了而去拉"实际发出去几次。
    // 为什么单独数：`只拉一次`是用户明确要求的，而它必须能被**外部**验证 ——
    // account-sync 的模块命名空间是只读的（ESM 规定），测试台没法往 reconcileAccount 上装探针，
    // 所以计数放在这边，测试台读这个字段即可。
    pulls: 0,
    // **被问到过几次**（不管最后拉没拉）。用它才能证明"第二次确实问了、只是被'只拉一次'的闸挡回去了"
    // —— 否则"闸生效"和"根本没走到这里"在计数上长得一模一样。
    pullAttempts: 0,
};

/**
 * 恢复兜底用的拉取调用点。**单独抽成一个函数**的原因有两条：
 *   ① 它必须是可被替换的（测试台的 ?break= 反向对照要能把它换成"不拉"，
 *      而 ESM 的模块命名空间是只读的，装不到 account-sync 的导出上）；
 *   ② 计数要发生在**真正发起网络请求之前**（通过它记账，而不是等 reconcileAccount 返回）。
 */
export async function reconcileAccountOnce() {
    const mod = await import('../src/account-sync.js');
    return mod.reconcileAccount();
}

/**
 * "服务端备份开着吗"。**必须动态 import**：account-sync.js 静态依赖本模块（persist），
 * 本模块再静态依赖回去就是两个模块互相初始化。ESM 的一部分能扛住，但 account-sync
 * 顶层还有 globalThis 赋值和模块级状态，成环时很容易踩"用到时还没初始化"（TDZ）。
 * 动态 import 在函数体里求值，那时两边都已就绪。
 */
export async function accountSyncOn() {
    try {
        const mod = await import('../src/account-sync.js');
        return !!mod.accountSyncEnabled();
    } catch {
        // 拿不到就当"没开"：这时不拉是安全的一侧（乱拉才可能把本机数据搅乱）
        return false;
    }
}

/** 供测试台把"拉取超时"调到毫秒级；生产不改（见 RECOVERY_PULL_TIMEOUT_MS）。 */
export function pullTimeoutMs() {
    const override = Number(globalThis.__ofaiPullTimeoutMs);
    return Number.isFinite(override) && override > 0 ? override : RECOVERY_PULL_TIMEOUT_MS;
}

// 只拉一次：这一轮启动里"因为恢复不了而去拉"到底拉没拉过。

/**
 * 恢复不了 → 从服务器拉**一次**。
 *
 * 为什么用 reconcileAccount() 而不是 pullAccountIfNewer() / 裸读远端那一层：
 *   · 裸读远端只是"把远端读出来"，读完**不写进本机**，还得自己接 applyPackToStores
 *     —— 那是把同步的合并规则抄第二遍，最容易抄漏（撤回墓碑、楼层级合并、指针裁决全在里面）。
 *   · pullAccountIfNewer() 有 12 秒节流（启动时那次刚把节流窗口用掉，我们这次会被直接静默跳过），
 *     而且它读的是**模块内存里**的 lastAppliedDigest，会得出"这份我已经有了"而跳过。
 *   · reconcileAccount() 是那条**有"远端是否更新/更多"判定、且永远按 id 合并不整份覆盖**的路：
 *     它先读远端，再用"本机实际条数 vs 服务器清单"和内容指纹双重核对，决定"要不要拉"，
 *     合并不丢本机独有条目；拉完它自己会 bindWorkspaceFromSettings() 重新绑指针。
 *     返回 { skipped } = 备份开关关着，{ empty } = 服务器上没有备份，
 *     { pulled } = 真拉了，{ ok } = 核过了、不需要拉。
 * 返回值里如实区分这几种，绝不说"我拉过了"。
 */
export async function pullOnceForRecovery() {
    // 测试台的反向对照开关（生产里永不设置）：把一个"做坏了的行为"装回来的唯一入口。
    // 为什么需要它：ESM 的模块命名空间属性是**只读**的 —— 测试台写
    // `persist.recoverResumePosition = ...` / `persist.recordConvScroll = ...` 会静默失败
    // （实测 "Cannot assign to property 'recoverResumePosition' of [object Module]"），
    // 那样"破坏实验"就成了空转：报告里会出现"破坏之后还是全绿"的假象。
    // 写法照本模块已有的 __ofaiPullTimeoutMs 先例。
    const off = globalThis.__ofaiBreak || {};
    // pullAttempts = "被问到过几次要不要拉"（不管最后拉没拉）。
    // 为什么必须有它："第二次没拉"有两种完全不同的原因 —— ① 闸挡住了（正常）；
    // ② 压根没走到这一步（比如那条对话已经能找到了）。只看 pulls 两者长得一模一样，
    // 断言很容易写成假绿。有了它，测试台可以先断言"第二轮确实问了"，再断言"问了也没拉"。
    OFAI_RESUME_POS.pullAttempts = (OFAI_RESUME_POS.pullAttempts || 0) + 1;
    if (off.recovery) {
        // 走**真实的**"不拉"那条路（而不是伪造一个返回值）：这样"没开服务端备份就不许拉"
        // 的提示文案、状态栏、计数全都仍然是真代码写出来的，只有"决定要拉"这一步被按住。
        return { ok: false, reason: 'sync-off', detail: '（break=norescue：未从服务器恢复）' };
    }
    // off.pullEveryTime（测试台反向对照）：去掉"只拉一次"的闸，每问一次就拉一次
    if (ST.recoveryPulledOnce && !off.pullEveryTime) {
        return { ok: false, reason: 'already-pulled', detail: '这次启动已经拉过一次，不再重复拉' };
    }
    ST.recoveryPulledOnce = true;

    if (!(await accountSyncOn())) {
        return {
            ok: false, reason: 'sync-off',
            detail: '账号备份已关闭，未从服务器查找。'
                + '要让它回来，先在设置里「存储与备份」打开服务端备份。',
        };
    }

    const started = Date.now();
    setSyncStatus('pull', '正在从服务器查找上次的会话');
    let outcome = null;
    let timedOut = false;
    let err = null;
    OFAI_RESUME_POS.pulls += 1;
    try {
        outcome = await Promise.race([
            reconcileAccountOnce(),
            new Promise((resolve) => {
                setTimeout(() => { timedOut = true; resolve(null); }, pullTimeoutMs());
            }),
        ]);
    } catch (e) {
        err = (e && e.message) || String(e);
    }
    const ms = Date.now() - started;

    if (timedOut) {
        setSyncStatus('err', '查找上次会话超时（等待 ' + Math.round(ms / 1000) + ' 秒），先按本机的来');
        return { ok: false, reason: 'timeout', detail: '拉取超时（' + ms + 'ms），没有改动本机内容' };
    }
    if (err) {
        setSyncStatus('err', '从服务器恢复上次会话失败：' + err);
        return { ok: false, reason: 'error', detail: err };
    }
    const o = outcome || {};
    if (o.skipped) {
        return { ok: false, reason: 'sync-off', detail: '没有从服务器拉：服务端备份是关着的' };
    }
    if (o.error) {
        setSyncStatus('err', '从服务器找上次那条对话失败：' + o.error);
        return { ok: false, reason: 'error', detail: String(o.error) };
    }
    if (o.empty) {
        setSyncStatus('ok', '服务器上还没有备份，没东西可拉');
        return { ok: false, reason: 'no-remote', detail: '服务器上没有备份，没东西可拉' };
    }
    if (o.pulled) {
        addLog('已从服务器拉取一次', '本机缺少上次的会话或进度，已从服务器恢复（用时 ' + ms + 'ms）。');
        return { ok: true, reason: 'pulled', detail: '已从服务器拉取并合并（' + ms + 'ms）' };
    }
    // o.ok / 其它：判定为"不需要拉"，如实说出来，不假装拉过。
    return {
        ok: false, reason: 'up-to-date',
        detail: '服务器与本机一致，未下载（' + ms + 'ms）',
    };
}

/**
 * 启动时：上次那条对话 + 它的滚动进度，恢复不了就（按规矩）拉一次。
 *
 * 两种"恢复不了"，语义务必分清：
 *   (a) **找不到这个对话**：设置里记着 id，本机按 id 查不到它（被删了 / 新设备 / 清过站点数据）。
 *       名字只用来把话说清楚，**判据只有 id**（名字会重复、会改，拿名字匹配必然出错）。
 *   (b) **本机没有这个进度**：没有这条对话的滚动记录（**不拉** —— 内容是全的，为它打服务器是白打），
 *       或者记录说"当时有 N 条"而本机现在少于 N 条（**要拉** —— 这是内容真的缺了）。
 *       "位置数字超出总高度但条数对得上"按**钳到有效范围**处理，不拉（布局变化而已，见 resolveConvScrollPlan）。
 *
 * 返回 { missing, progressBad, pulled, restored, found, saved, reason, error }，给 index.js 和测试台看。
 */
export async function recoverResumePosition() {
    OFAI_RESUME_POS.at = Date.now();
    OFAI_RESUME_POS.error = '';
    OFAI_RESUME_POS.pulled = false;
    OFAI_RESUME_POS.resolved = false;
    OFAI_RESUME_POS.restored = false;
    OFAI_RESUME_POS.pullReason = '';
    OFAI_RESUME_POS.pullDetail = '';

    const pre = await precheckResumePosition();
    OFAI_RESUME_POS.missingConversation = !!pre.missing;
    OFAI_RESUME_POS.progressBad = !!pre.progressBad;

    if (pre.pullReason) {
        OFAI_RESUME_POS.reason = pre.hint || '恢复不了，去服务器拉一次';
        if (pre.hint) {
            addLog('恢复上次的位置：本机没有，准备从服务器拉一次',
                pre.hint + '（仅在启用账号备份时下载。）');
        }
        const res = await pullOnceForRecovery();
        OFAI_RESUME_POS.pulled = !!res.ok;
        OFAI_RESUME_POS.pullReason = res.reason;
        OFAI_RESUME_POS.pullDetail = res.detail || '';
        if (!res.ok) {
            OFAI_RESUME_POS.reason = (pre.hint ? pre.hint + ' ' : '') + (res.detail || '没有从服务器拉。');
            addLog('恢复上次的位置：没有从服务器拉', (pre.hint ? pre.hint + ' ' : '') + (res.detail || ''));
        }
        // 拉完看结果：**用存储里有没有那条对话判**，不看任何过期标志。
        // 注意"拉回来了"和"恢复了"是两件事：这条对话进本机了，不代表它成了当前这条
        // （reconcileAccount 的指针裁决会保留本机仍然有效的那条指针，那是数据安全的设计）。
        const foundTarget = !!(pre.targetId && await getConversation(pre.targetId).catch(() => null));
        if (res.ok) {
            if (foundTarget) {
                OFAI_RESUME_POS.missingConversation = false;
                ST.missingResumePointer = '';   // 那条对话回来了，锁存可以清了
                OFAI_RESUME_POS.reason = (pre.hint || '本机没有上次的会话。')
                    + '已经从服务器拉进本机了'
                    + (OFAI.currentConversationId === pre.targetId ? '，并且已经切回它。' : '（当前停在这一条：'
                        + await describeCurrent() + '）。');
            } else {
                OFAI_RESUME_POS.reason = (pre.hint || '上次那条对话本机没有。')
                    + '服务器上也没有这一条 —— 本机现在停在这条对话上：' + await describeCurrent() + '（不是新开的空对话）。';
            }
            // 内容变了：把"本机这份是不是短了"的判据复位，免得下次启动又判成短了再拉一次。
            settleConvScrollRecord(OFAI.currentConversationId);
        } else {
            OFAI_RESUME_POS.reason = (pre.hint ? pre.hint + ' ' : '') + (res.detail || '没有从服务器拉。');
            if (pre.hint2) OFAI_RESUME_POS.reason += ' ' + pre.hint2;
        }
    }

    return finalizeResumePosition(pre);
}

/** 当前这条对话叫什么（只用于给用户看的文案）。 */
export async function describeCurrent() {
    const id = OFAI.currentConversationId || '';
    if (!id) return '（当前没有对话）';
    const conv = await getConversation(id).catch(() => null);
    const name = cleanConvName(conv && conv.title) || recentConversationName(id);
    return convLabel(name) || id;
}

/**
 * 恢复前的判定。**这里不碰 DOM**（启动时侧栏可能还没建），判据只用存储里的东西：
 *   ① 设置里记的那条对话（`lastConversationId`）在本机**按 id** 找不找得到；
 *   ② 它的滚动进度记录在不在、记录里的**条数**和本机会话的条数对不对得上。
 * 这两样在内存 / IndexedDB 里就有，零布局依赖 —— 所以它不会被"侧栏还没建好"这种
 * 时序问题影响，也不必为此去打服务器。
 *
 * ⚠️ 为什么这里要**重新查一遍**指针，而不是直接用 bindWorkspaceFromSettings 留下的
 * `ST.bindPointerMissing` 标志：那个标志说的是"绑定那一刻找不到"，而绑定失败之后
 * 指针已经被改成了一条**能找到的**兜底对话（还落了盘）—— 那个标志是**过期的**，
 * 拿它当判据会把"上次那条丢了"误判成"什么都没缺"。这里按当前指针现查。
 */
export async function precheckResumePosition() {
    let missing = false;
    let progressBad = false;
    let pullReason = '';
    let hint = '';
    let hint2 = '';
    // 「上次打开的那条」怎么定：
    //   ① 锁存的那条（绑定那一刻找不到的）最优先 —— 绑定失败会把指针改成兜底那条并落盘，
    //      现读 settings.lastConversationId 只会读到一条**正常存在**的对话（实测踩过）；
    //   ② 其次才是设置里的指针；
    //   ③ 最后退回最近对话列表的第一条。
    // ③ 不是多余的：`settings.lastConversationId` 会被别处的写入（落盘的那个钩子）改掉，
    //    而最近列表里第一条就是"最近真正打开过的那条"，正好补上。
    const recentTop = (recentList()[0] || {}).id || '';
    const candidates = [...new Set([ST.missingResumePointer, OFAI.settings.lastConversationId, recentTop].filter(Boolean))];
    // 先看**第一条**（优先级最高的那条）到底在不在本机：
    // 它不在，就是"找不到这个对话"，要拉；不能在下面找兜底的时候把它顶掉。
    // （这里踩过一次：兜底循环把 want 改成了"能找到的那条"，于是"上次那条丢了"被
    //  误判成"什么都没缺"，一次都不拉 —— 实测候选是 ["conv_from_server", 兜底id]。）
    // 注意：**不能**顺手把兜底那条的正文拿来用 —— 那会变成"用别的对话的内容冒充上次那条"，
    // 恢复出来的位置也就没有意义了。
    let want = '';
    let wantConv = null;
    let fromFallback = false;
    // ① 只看**优先级最高的那条**在不在本机 —— 它不在，就是"找不到这个对话"。
    // 不能因为"还有别的对话存在"就把它顶掉（这里踩过：兜底循环把 want 换成了能找到的那条，
    // 于是"上次那条丢了"被误判成"什么都没缺"，一次都不拉）。
    if (candidates.length) {
        want = candidates[0];
        wantConv = await getConversation(want).catch(() => null);
    }
    // ② 它真的不在，才退到后面的候选（只为了**能画点什么**，绝不拿它的内容冒充上次那条）
    if (!wantConv && candidates.length > 1) {
        for (const c of candidates.slice(1)) {
            const rec = await getConversation(c).catch(() => null);
            if (rec) { want = c; wantConv = rec; fromFallback = true; break; }
        }
    }
    try { (globalThis.__ofaiPre = globalThis.__ofaiPre || []).push({ latch: ST.missingResumePointer, last: OFAI.settings.lastConversationId, recentTop, candidates, want, hit: !!wantConv, fromFallback }); } catch { /* ignore */ }

    if (!want) {
        // 从来没有记过"上次打开哪条"（全新装、或这个字段还没写过）：没什么可恢复的，
        // 也不该为它去打服务器。
        hint2 = '设置里没有记着上次打开的是哪条对话（新装的、或者还没打开过对话）——不用去服务器拉。';
        return { missing: false, progressBad: false, pullReason: '', hint, hint2, name: '', targetId: '', convId: OFAI.currentConversationId || '' };
    }

    const name = (cleanConvName(wantConv && wantConv.title)) || recentConversationName(want);
    if (!wantConv || fromFallback) {
        // 第 (a) 种：**找不到这个对话**。只看 id —— 名字只是拿来把话说清楚的。
        // fromFallback 也算：候补那条只是"能画"，不是用户上次打开的那条。
        missing = true;
        pullReason = 'conversation-missing';
        hint = '上次打开的对话' + convLabel(name) + '在这台机器上找不到（按 id 查的）。';
    } else {
        const rec = convScrollProgress(want);
        const localMsgs = Array.isArray(wantConv.session?.convHistory) ? wantConv.session.convHistory.length : 0;
        const recordedMsgs = Number(rec?.msgs);
        if (!rec) {
            // 第 (b) 种的一半：**本机没有这个进度**。这一支**不拉** ——
            // 没有记录最常见的原因就是"这条对话从没滚过 / 这个功能刚上线"，本机内容是全的，
            // 为它打一次服务器纯属白跑。只有"记录说本机这份短了"才值得拉（下面那一支）。
            hint2 = '本机有这条对话，但没有它的滚动进度记录（可能从没滚过）——不用去服务器拉。';
        } else if (Number.isFinite(recordedMsgs) && recordedMsgs > 0 && localMsgs < recordedMsgs) {
            // 第 (b) 种的另一半：记录说着 40 条、本机只剩 4 条 —— 这是**内容真的缺了**。
            progressBad = true;
            pullReason = 'progress-shorter';
            hint = '「' + (name || '上次的会话') + '」在本机的进度对不上：'
                + '记进度时它有 ' + recordedMsgs + ' 条。 ' + localMsgs + ' 条。';
        }
    }
    return { missing, progressBad, pullReason, hint, hint2, name, targetId: want, convId: OFAI.currentConversationId || '' };
}

/** 恢复后的收尾：到底有没有恢复成、要不要如实告诉用户。 */
export async function finalizeResumePosition(pre) {
    let found = false;
    try {
        found = !!(OFAI.currentConversationId && await getConversation(OFAI.currentConversationId));
    } catch { found = false; }
    OFAI_RESUME_POS.found = found;
    const saved = found ? convScrollProgress(OFAI.currentConversationId) : null;
    if (found) {
        OFAI_RESUME_POS.resolved = true;
        if (!OFAI_RESUME_POS.reason) {
            OFAI_RESUME_POS.reason = OFAI.settings.lastConversationId === OFAI.currentConversationId
                ? (saved ? '本机有这条对话和它的滚动进度，直接恢复'
                    : '本机有这条对话，但没有它的滚动进度记录（可能从没滚过）')
                : '本机没有上次的会话，已打开：' + OFAI.currentConversationId;
        }
    } else {
        // **绝不**在这里"静默开一个新的空对话假装成功"：新建对话是别的路径的事，
        // 这里只把事实说清楚，交给 index.js 用状态栏/日志告诉用户。
        OFAI_RESUME_POS.reason = (OFAI_RESUME_POS.reason || '未恢复上次的会话')
            + ' 本机现在一条对话都没有。';
    }
    // 位置就绪 → 让界面试一次把滚动进度放回去（侧栏还没开时它是空操作，建侧栏时会再试一次）。
    let restored = false;
    try { restored = await restoreConvScrollFor(OFAI.currentConversationId); } catch { restored = false; }
    OFAI_RESUME_POS.restored = restored;
    return {
        missing: !!OFAI_RESUME_POS.missingConversation,
        progressBad: !!OFAI_RESUME_POS.progressBad,
        pulled: !!OFAI_RESUME_POS.pulled,
        restored, found, saved: saved || null,
        reason: OFAI_RESUME_POS.reason, error: OFAI_RESUME_POS.error, name,
    };
}

/** 启动时那个坑：ST.recoveryPulledOnce 是模块级变量，测试台要在同一页面重跑就得能清。 */
export function debugResumeLatch() {
    return { missingResumePointer: ST.missingResumePointer, bindPointerMissing: ST.bindPointerMissing, recoveryPulledOnce: ST.recoveryPulledOnce };
}

/**
 * **仅供测试台**：把"这一轮启动只拉一次"的闸放开（**不动**探针计数、也**不动**锁存）。
 *
 * 为什么单独要这么一个：`resetResumePosForTest()` 会把 OFAI_RESUME_POS.pulls 清零，
 * 而"两轮之间累计了几次"这条断言正是靠这个计数 —— 在中间清零会把测量本身弄坏
 * （实测：第二轮明明拉了，累计却仍然报 1，断言假红）。
 */
export function releaseRecoveryGateForTest() {
    ST.recoveryPulledOnce = false;
}

export function resetResumePosForTest() {
    // ⚠️ 刻意**不清** ST.missingResumePointer：它是"绑定那一刻找不到的那条对话"，
    // 由 bindWorkspaceFromSettings 负责设置/在真正找回来时清除。清掉它等于把被测对象擦掉，
    // 恢复流程就会误判成"什么都没缺"（实测踩过）。
    ST.recoveryPulledOnce = false;
    // 滚动进度是"内存 + 库"两份，重置时**不动库**：库是持久层，测试台要重摆场景就自己清库
    // （盘上那份由 loadScrollProgress() 读回来）。这里只把"有没有未落盘的改动"重置掉。
    scrollProgress.dirty = false;
    OFAI_RESUME_POS.at = 0;
    OFAI_RESUME_POS.reason = '';
    OFAI_RESUME_POS.error = '';
    OFAI_RESUME_POS.pulled = false;
    OFAI_RESUME_POS.resolved = false;
    OFAI_RESUME_POS.restored = false;
    OFAI_RESUME_POS.found = false;
    OFAI_RESUME_POS.pullReason = '';
    OFAI_RESUME_POS.pullDetail = '';
    OFAI_RESUME_POS.pulls = 0;
    OFAI_RESUME_POS.pullAttempts = 0;
}

// ── 滚动进度的 DOM 那一半：由 ui/conversation.js 注册（它才知道滚动容器和"画完了没有"）──

export function setConvScrollDom({ measure, restore } = {}) {
    // measure 目前用不到（判定只靠条数，不靠布局，见 precheckResumePosition），
    // 但接口留着：以后要按像素复核时不用再改一遍两边的契约。
    void measure;
    ST.restoreConvScrollFn = typeof restore === 'function' ? restore : null;
}

/** 把滚动进度放回对话区。返回 true 表示"确实动了 DOM 并且位置已经落到位"。 */
export async function restoreConvScrollFor(id) {
    // 测试台反向对照（生产永不设置）：装回"启动不恢复滚动位置"的旧行为。
    if (globalThis.__ofaiBreak && globalThis.__ofaiBreak.restoreScroll) return false;
    if (!ST.restoreConvScrollFn) return false;
    try { return await ST.restoreConvScrollFn(id); } catch { return false; }
}

/**
 * 拉取成功之后，把这条对话的进度记录按**本机现在的内容**对齐。
 *
 * 为什么需要：判定"本机这份短了"靠的是条数差。如果拉完不复位，下次启动还会拿同一个
 * 条数差再判一次 → 又拉一次（每次开页面都白打一次服务器）。这里只改条数/高度这类
 * **判据字段**，滚动位置（bottom）保持不动 —— 用户想回到的地方不该因为一次同步被重置。
 */
export function settleConvScrollRecord(id) {
    const cid = cleanConvId(id);
    if (!cid) return;
    const map = scrollMap();
    const rec = map[cid];
    if (!rec) return;
    rec.msgs = 0;   // 0 = "不知道"，判定里刻意跳过（见 resolveConvScrollPlan 的 recordedMsgs > 0 条件）
    rec.at = Date.now();
    markScrollDirty();
    try { saveSettings(); } catch { /* ignore */ }
}

// ── 滚动进度：存在哪、什么时候写 ──────────────────────────────────────────
//
// 存哪：**不进设置**。插件设置是酒馆设置文件的一部分，而酒馆保存设置时会把
// **整个 settings.json 重新序列化一遍**。滚动进度这张表每滚一下就变一次，放在设置里
// 等于"让每次滚动都可能引发一次全文件重写"（老实现是节流 500ms 一次 saveSettings()，
// 而每次 saveSettings() 都会让酒馆重写 77MB 的设置文件 —— 真机实测就是这样把堆打满崩掉的）。
// 所以这张表改存**插件自己的库**（IndexedDB 的 files store，见文件头 SCROLL_WS_ID 的说明），
// 设置里一个字节都不留。
//
// 什么时候写：滚动过程中**只改内存**（一次 IO 都不做），只在下面这几个"用户要离开了"的
// 时刻落盘 —— 切对话 / 页面隐藏 / 卸载 / 切后台 / 拉取恢复后对齐进度。
// 这几处本来就各写一次设置（指针、最近列表），所以顺带把库写掉并不增加写盘次数。
export const scrollProgress = { mem: null, dirty: false, persisted: '', loaded: false, loadStarted: false };

/** 内存里那张表（懒初始化；老存档里的 settings.convScroll 在这里一次性接管过来）。 */
export function scrollMap() {
    if (!scrollProgress.mem) {
        // 老存档的滚动进度在 settings.convScroll 里 → 接管进内存，并把那个字段从设置里删掉。
        // 删掉是**刻意的**：这一份数据从此归库里那份管，留在设置里只会让它跟着设置文件变大。
        // （正常路径上 loadSettings 早就接管过了；这里是兜底：别的入口直接调 convScrollProgress
        //   时也不会把老字段留在设置里。）
        takeOverLegacyScrollFromSettings();
        if (!scrollProgress.mem) scrollProgress.mem = {};
    }
    return scrollProgress.mem;
}

/**
 * 把老存档里的 `settings.convScroll` 接管进内存表，并把这个字段从设置里**删掉**。
 *
 * 为什么单独一个函数、而且要在 loadSettings 里就调：这张表长在设置上时，任何一次
 * saveSettings()（`{...OFAI.settings}` 整份写回）都会把它带回设置袋 —— 于是"搬走"这件事
 * 只是写在注释里，实测 bag 里始终留着 convScroll（`harness_resume_pos` 的 ①/③ 两条断言）。
 * 接管要趁早，而且删字段和"内容进内存"必须是同一步，不能只做一半。
 *
 * 内容进内存之后：等库读完（loadScrollProgress）会与库里那份**合并**，内存优先；
 * 真正落盘由下一次"离开时刻"（切对话 / 页面隐藏 / flushConvScrollNow）完成。
 *
 * @returns {boolean} 这次是否真的从设置里接管到了内容
 */
export function takeOverLegacyScrollFromSettings() {
    const s = OFAI.settings;
    if (!s || !Object.prototype.hasOwnProperty.call(s, 'convScroll')) return false;
    const legacy = s.convScroll;
    delete s.convScroll;
    let map = {};
    try { map = normalizeConvScroll(legacy); } catch { map = {}; }
    const n = Object.keys(map).length;
    if (!n) return false;
    // 内存里已有的那份更新（用户在当前这一轮已经滚过）→ 它优先，老存档只补缺的那几条。
    scrollProgress.mem = { ...map, ...(scrollProgress.mem || {}) };
    scrollProgress.migratedFromSettings = true;
    markScrollDirty();
    return true;
}

export function markScrollDirty() { scrollProgress.dirty = true; }

/**
 * 从库里读回滚动进度，与内存里那份**按对话 id 合并**（内存优先）。
 *
 * 为什么是合并，而不是"内存脏就整份不读"：
 *   · 内存脏有两种来源 —— 用户在当前这一轮已经滚过（他选的新位置必须赢），
 *     或者老设置里那份刚被接管进来（也是权威的）；
 *   · 但两种情况下库里**别的对话**的记录仍然是有效的。整份不读会把它们一起丢掉：
 *     实测症状是"切回另一条对话时位置没了"，而这条链上根本看不出是谁吃掉的。
 * 读不到（IndexedDB 不可用 / 文件不存在 / 解析失败）都不算失败：按"库里没有"处理，
 * 并把 loaded 置真（"这一轮已经问过库了"这件事本身是准确的信息，诊断/测试台读它）。
 *
 * @returns {Promise<boolean>} 是否真的读到了库（false = 库里现在没有这份文件）
 */
export async function loadScrollProgress() {
    let diskText = null;
    if (OFAI.idbAvailable) {
        try {
            const rec = await readWorkspaceFile(SCROLL_WS_ID, SCROLL_PATH);
            if (rec && typeof rec.text === 'string') diskText = rec.text;
        } catch { diskText = null; }
    }
    let disk = {};
    if (diskText) {
        try { disk = normalizeConvScroll(JSON.parse(diskText)); } catch { disk = {}; }
    }
    // 同步路径（replaceAllStores）会把 files store 整个换掉，库里这份可能已经被清掉；
    // 此时内存里那份（用户刚滚的 / 刚从老设置接管的）必须原样活着，所以合并时内存优先。
    const merged = normalizeConvScroll({ ...disk, ...(scrollProgress.mem || {}) });
    scrollProgress.persisted = diskText || '{}';
    scrollProgress.mem = merged;
    scrollProgress.loaded = true;
    if (JSON.stringify(merged) !== JSON.stringify(disk)) markScrollDirty();
    return diskText !== null;
}

/** 把内存里那张表写进插件自己的库。**只写库，不碰设置**。 */
export async function saveScrollProgress() {
    const map = scrollProgress.mem || {};
    try {
        await writeWorkspaceFile(SCROLL_WS_ID, SCROLL_PATH, JSON.stringify(map), 'application/json');
        scrollProgress.persisted = JSON.stringify(map);
        scrollProgress.dirty = false;
        scrollProgress.flushCount = (scrollProgress.flushCount || 0) + 1;
        scrollProgress.lastFlushAt = Date.now();
        scrollProgress.lastFlushBytes = scrollProgress.persisted.length;
        // 测试台用的观察点（生产里没人注册）：让测试台能"等条件"而不是"猜延时"。
        if (scrollProgress.onFlush) { try { scrollProgress.onFlush(JSON.parse(scrollProgress.persisted)); } catch { /* ignore */ } }
        return true;
    } catch { return false; }
}

/**
 * 记一笔某个对话的滚动进度：**只改内存**，一个字节都不写设置。
 *
 * 老实现是"节流 500ms 就 saveSettings() 一次"，而 saveSettings() 会让酒馆把整个设置文件
 * 重新序列化一遍 —— 滚动一次屏就让服务器重写一遍设置，这正是 2026-10-03 那次堆爆的直接推手。
 * 现在滚动过程零设置写入；落盘只发生在"要离开了"的时刻（切对话 / 页面隐藏 / 卸载）。
 *
 * @param {string} id  对话 id
 * @param {number} bottom  距底部像素
 * @param {number} height  当时的内容总高
 * @param {{msgs?:number, hot?:boolean}} [opts]  hot=true 表示"立刻落盘"（切对话/离开页面）
 * @returns {boolean} 是否**立刻落盘**了（false = 只记在内存里，等下次离开时刻再落）
 */
export function recordConvScroll(id, bottom, height, opts = {}) {
    // 测试台反向对照（生产永不设置）：装回"滚动进度只存在内存里、从不落盘"的旧行为。
    if (globalThis.__ofaiBreak && globalThis.__ofaiBreak.saveScroll) return false;
    const cid = cleanConvId(id);
    const b = Number(bottom);
    if (!cid || !Number.isFinite(b) || b < 0) return false;
    const msgCount = Math.max(0, Math.round(Number(opts.msgs) || 0));
    const rec = {
        id: cid,
        bottom: Math.round(b),
        height: Math.max(0, Math.round(Number(height) || 0)),
        // 条数也要记：恢复时判"本机这份是不是比记录时短"靠它（比高度可靠，见 resolveConvScrollPlan）
        msgs: msgCount,
        at: Date.now(),
    };
    // 内存始终是最新的：切回这条对话要能立刻读到它（不等任何 IO）。
    const map = scrollMap();
    map[cid] = { bottom: rec.bottom, height: rec.height, msgs: rec.msgs, at: rec.at };
    const ids = Object.keys(map);
    if (ids.length > CONV_SCROLL_MAX) {
        ids.sort((a, b2) => (Number(map[a].at) || 0) - (Number(map[b2].at) || 0));
        ids.slice(0, ids.length - CONV_SCROLL_MAX).forEach((k) => { delete map[k]; });
    }
    markScrollDirty();
    if (opts.hot === true) {
        // 立刻落：这是"切对话 / 页面隐藏 / 卸载"这类场合，用户马上要走了。
        // 内存里那份已经在上面写好了，这里只需要把它推到库里。
        saveScrollProgress().catch(() => { /* 写不进库不能影响滚动本身 */ });
        return true;
    }
    // 普通滚动：到此为止。**不写设置、不写库、不排定时器。**
    // 尾随写不需要定时器：下一次离开时刻（切对话/hidden/pagehide）会带上内存里最新那份。
    return false;
}

/** 把还挂着的滚动进度立刻落盘（切后台 / 页面要卸载时调）。内存里没有改动就什么都不做。 */
export function flushConvScrollNow() {
    if (!scrollProgress.dirty) return false;
    if (!scrollProgress.mem) return false;
    saveScrollProgress().catch(() => { /* ignore */ });
    return true;
}

// 恢复时"差这么几像素就当没差"：布局取整/滚动条宽度变化都会有一两像素出入。
export const CONV_SCROLL_TRIM_PX = 4;

/** 把任意来源的滚动进度表规整成 { [对话id]: {bottom,height,msgs,at} }，并按上限裁到最新 N 条。 */
export function normalizeConvScroll(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    const entries = [];
    for (const [k, v] of Object.entries(raw)) {
        const id = cleanConvId(k);
        if (!id || !v || typeof v !== 'object') continue;
        const bottom = Number(v.bottom);
        if (!Number.isFinite(bottom) || bottom < 0) continue;
        entries.push([id, {
            bottom: Math.round(bottom),
            height: Math.max(0, Math.round(Number(v.height) || 0)),
            msgs: Math.max(0, Math.round(Number(v.msgs) || 0)),
            at: Number(v.at) || 0,
        }]);
    }
    // 超上限先丢最旧的（at 小的）
    entries.sort((a, b) => (b[1].at || 0) - (a[1].at || 0));
    entries.slice(0, CONV_SCROLL_MAX).forEach(([id, rec]) => { out[id] = rec; });
    return out;
}

/** 某个对话记着的滚动进度（没有就是 null）。 */
export function convScrollProgress(id) {
    const cid = cleanConvId(id);
    if (!cid) return null;
    const rec = scrollMap()[cid];
    return rec ? { ...rec } : null;
}

/** ui/conversation.js 注册"立刻把当前对话的滚动进度收下来"的钩子（切对话前调）。 */
export function setConvScrollSaveHook(fn) {
    ST.convScrollSaveHook = typeof fn === 'function' ? fn : null;
}

/** ui/conversation.js 注册"按需同步刚拉回一条实体"的回调（用来重画当前对话）。 */
export function setEntityPulledHook(fn) {
    ST.entityPulledHook = typeof fn === 'function' ? fn : null;
}

export function runEntityPulledHook(info) {
    try {
        const fn = ST.entityPulledHook;
        if (!fn) return;
        const out = fn(info);
        if (out && typeof out.catch === 'function') out.catch(() => { });
    } catch { /* 重画失败不影响"内容已经写进库"这件事 */ }
}

// ── 滚动进度：给测试台/诊断用的只读入口 ────────────────────────────────────
// 滚动进度现在有两份：**内存那份**（滚动时随时更新，权威）和**库里那份**（只在离开时刻写）。
// 测试台要能分别看这两份，否则"滚动过程不写设置"和"离开时确实落盘"两件事就没法分开断言。
/** 内存里那张表（只读副本）。 */
export function scrollTableSnapshot() {
    const out = {};
    for (const [k, v] of Object.entries(scrollMap())) out[k] = { ...v };
    return out;
}

/** 库里那份（最近一次成功写入后留下的字符串形式）+ 有没有未落盘的改动。 */
export function scrollPersistState() {
    return {
        dirty: !!scrollProgress.dirty,
        loaded: !!scrollProgress.loaded,
        migratedFromSettings: !!scrollProgress.migratedFromSettings,
        persisted: scrollProgress.persisted,
        flushCount: Number(scrollProgress.flushCount) || 0,
        lastFlushAt: Number(scrollProgress.lastFlushAt) || 0,
        lastFlushBytes: Number(scrollProgress.lastFlushBytes) || 0,
        wsId: SCROLL_WS_ID,
        path: SCROLL_PATH,
    };
}

/** 测试台用：等下一次"落库"发生（条件等待，不猜延时）。 */
export function setScrollFlushObserver(fn) {
    scrollProgress.onFlush = typeof fn === 'function' ? fn : null;
}

/**
 * 测试台用：模拟"页面刚打开时那次从库里读滚动进度"。
 * 和 resetConvScrollForTest 的区别：**不动库**，只把内存那份清成"还没读过"，再从库里重读一次。
 * 模拟"刷新"要的正是这个（库里那份必须活下来）。
 */
export async function loadScrollProgressForTest() {
    scrollProgress.mem = {};
    scrollProgress.persisted = '{}';
    scrollProgress.dirty = false;
    scrollProgress.loaded = false;
    scrollProgress.migratedFromSettings = false;
    return loadScrollProgress();
}

/**
 * 测试台用：把滚动进度重置成"这个页面刚启动、库里什么都没有"的状态。
 * ⚠️ 它会**删掉库里那份**（模拟全新设备），所以"模拟刷新"**不要**用这个 —— 用 loadScrollProgressForTest。
 */
export async function resetConvScrollForTest() {
    scrollProgress.mem = {};
    scrollProgress.persisted = '{}';
    scrollProgress.dirty = false;
    scrollProgress.loaded = true;
    scrollProgress.migratedFromSettings = false;
    scrollProgress.onFlush = null;
    scrollProgress.flushCount = 0;
    scrollProgress.lastFlushAt = 0;
    scrollProgress.lastFlushBytes = 0;
    try { await deleteWorkspaceFile(SCROLL_WS_ID, SCROLL_PATH); } catch { /* 没有就算了 */ }
    return true;
}

export function runConvScrollSaveHook() {
    try { ST.convScrollSaveHook?.(); } catch { /* 收进度失败绝不能挡住切对话 */ }
}

// 换对话 / 首次绑定之后，把"这条对话刚被用过"记进最近列表。
// 名字取会话记录里的 title（对话内容变了标题也会变，所以每次切都刷新一次名字）。
export async function noteRecent(conv) {
    if (!conv) return;
    const title = cleanConvName(conv.title);
    let name = title;
    if (!name) {
        // 记录里没标题：按"内容里第一条用户消息"现算一个，和界面显示的口径一致
        try { name = cleanConvName(currentConversationTitle()); } catch { name = ''; }
    }
    noteRecentConversation(conv.id, name);
}

export function applyChromePrefsFromSettings() {
    OFAI.sidebarWidth = clampSidebarWidth(OFAI.settings.sidebarWidth);
    OFAI.chromeCollapsed = !!OFAI.settings.chromeCollapsed;
    OFAI.filePanelCollapsed = !!OFAI.settings.filePanelCollapsed;
    // 文件树里 `.ofai/`、`cache/` 这类点目录显不显示。默认 false（不看）。
    OFAI.fileTreeShowHidden = !!OFAI.settings.fileTreeShowHidden;
}

export function persistChromePrefs() {
    OFAI.settings.sidebarWidth = clampSidebarWidth(OFAI.sidebarWidth);
    OFAI.settings.chromeCollapsed = !!OFAI.chromeCollapsed;
    OFAI.settings.filePanelCollapsed = !!OFAI.filePanelCollapsed;
    OFAI.settings.fileTreeShowHidden = !!OFAI.fileTreeShowHidden;
    saveSettings();
}

export function seedChromeFromLegacySessionOnce(session) {
    if (!ST.chromeSeedPending) return;
    ST.chromeSeedPending = false;
    const src = session && typeof session === 'object' ? session : null;
    if (!src) {
        persistChromePrefs();
        return;
    }
    if (Number(src.sidebarWidth) > 0) {
        OFAI.settings.sidebarWidth = clampSidebarWidth(src.sidebarWidth);
    }
    if (src.chromeCollapsed != null) OFAI.settings.chromeCollapsed = !!src.chromeCollapsed;
    if (src.filePanelCollapsed != null) OFAI.settings.filePanelCollapsed = !!src.filePanelCollapsed;
    if (src.fileTreeShowHidden != null) OFAI.settings.fileTreeShowHidden = !!src.fileTreeShowHidden;
    applyChromePrefsFromSettings();
    try { saveSettings(); } catch { /* ignore */ }
}

export function saveSettings() {
    const ctx = getCtx();
    if (!ctx.extensionSettings) return;
    // 酒馆的设置还没读进来的时候**一次也不许写**：这时候内存里是出厂值，
    // 写进去就是把用户设置顶掉（2026-11-21 事故，53 项出厂值盖掉了 64 项真设置）。
    if (ST.settingsStoreUnconfirmed || OFAI.settingsPending) {
        try { addLog('酒馆的设置还没读进来，这次先不写盘（避免用出厂值覆盖你的设置）', '保存设置'); } catch { /* ignore */ }
        return;
    }
    const { lastWorkspaceId, lastConversationId } = OFAI.settings;
    // 数一数"设置被写了几次"（只为诊断/测试台；一个整数，不占地方）。
    // 为什么要它：滚动这类高频动作**不该**引起设置写入，而"到底写了几次"必须能量出来。
    ST.settingsWriteCount += 1;
    // 体积闸：**先量、再写**。这一步只做一次 JSON 序列化（和酒馆紧接着要做的全文件序列化同阶），
    // 换来的是"插件这一段一旦长胖，立刻在插件日志里点名字段"—— 而不是等它把服务器堆撑爆。
    // 刻意**不阻断**保存：挡掉保存会造成"用户改了设置却丢了"，比多一次序列化糟得多。
    try {
        guardSettingsBeforeSave(OFAI.settings, {
            context: 'saveSettings',
            warn: (text, detail) => addLog(text, detail || '设置体积'),
        });
    } catch { /* 体检本身绝不能挡住保存 */ }
    // 退化闸：这次要写的东西像不像"把用户设置换成了出厂值"。
    // 挡掉的情况**不写盘**（服务器上那份原样留着），并在日志/提示里说清楚 ——
    // "改了设置却没保存"是可以再点一次的麻烦，"用户设置被悄悄清空"是不可逆的事故。
    let regression = { blocked: false, reasons: [] };
    try {
        regression = guardSettingsRegression(OFAI.settings, { allowReset: !!OFAI.settingsResetIntent });
    } catch { /* 判断本身出错就不拦 */ }
    if (regression.blocked) {
        try { addLog('这次没有保存：设置看起来被清成了默认值（' + regression.reasons.join('；') + '）', '设置退化闸'); } catch { /* ignore */ }
        try { toast('warning', '设置看起来被清空了，这次没有写盘。刚才的改动没保存，原来的设置还在。'); } catch { /* ignore */ }
        return;
    }
    ctx.extensionSettings[MODULE_NAME] = {
        ...OFAI.settings,
        lastWorkspaceId: OFAI.currentWorkspaceId || lastWorkspaceId || '',
        lastConversationId: OFAI.currentConversationId || lastConversationId || '',
    };
    if (typeof ctx.saveSettingsDebounced === 'function') ctx.saveSettingsDebounced();
}

/** 这个页面里 saveSettings() 被调用了几次（诊断/测试台用；每次都包含一次全量序列化）。 */
export function settingsWriteCountOf() {
    return ST.settingsWriteCount;
}

/** 最近一次"写设置之前量到的体积"（测试台/诊断用）。 */
export function settingsVolumeReport() {
    return settingsVolumeState();
}

export function persistPointer() {
    try { globalThis.__ofaiPointer = (globalThis.__ofaiPointer || []).concat([{ at: 'persistPointer', cur: OFAI.currentConversationId, last: OFAI.settings.lastConversationId }]); } catch { /* ignore */ }
    OFAI.settings.lastWorkspaceId = OFAI.currentWorkspaceId || '';
    OFAI.settings.lastConversationId = OFAI.currentConversationId || '';
    saveSettings();
    // 地址栏底座跟真实当前会话走；路由未启动/正在恢复/当前是别家 hash 时该函数自己不做任何事。
    try { void import('../ui/hash-router.js').then((r) => r.syncOfaiConversation(OFAI.currentConversationId)).catch(() => {}); } catch { /* */ }
    // 指针是"刷新后回到哪一条"的唯一依据，**不能等防抖**。
    // 实测：切完会话 800ms 内刷新，酒馆那层 saveSettingsDebounced 还没触发，
    // 设置里存的还是旧指针，于是启动时绑回列表第一条（最近更新的那条）——
    // 用户看到的就是"每次刷新打开的会话不一样"。
    // 1500ms 之后刷新就正常，说明就是这一个窗口。
    // 这里补一次同步落盘：saveSettings() 已把值写进 extensionSettings，
    // 再让酒馆立刻把它排队发出去。切换会话这个动作本来就不频繁，代价可忽略。
    try {
        const ctx = getCtx();
        if (ctx && typeof ctx.saveSettings === 'function') ctx.saveSettings();
    } catch { /* 落盘失败也不能挡住切换 */ }
}

export function scheduleSessionSave() {
    if (ST.saveTimer) clearTimeout(ST.saveTimer);
    const wait = OFAI.isGenerating ? 1600 : SAVE_DEBOUNCE_MS;
    ST.saveTimer = setTimeout(() => {
        ST.saveTimer = null;
        ST.saveChain = ST.saveChain.then(() => persistSession()).catch((e) => {
            console.warn('[酒保] 保存会话失败', e);
        });
    }, wait);
}

/**
 * 立刻把"待写但还没写"的会话写掉。
 * 切到后台/页面要被冻结之前调：防抖定时器在隐藏标签页里可能被压到 1 次/分钟，
 * 甚至页面被冻结/回收时根本不会跑 —— 那时内存里的进度就白丢了。
 * 没有待写内容时什么都不做（不产生多余的写盘）。
 */
export function flushSessionSaveNow() {
    if (!ST.saveTimer) return false;
    clearTimeout(ST.saveTimer);
    ST.saveTimer = null;
    ST.saveChain = ST.saveChain.then(() => persistSession()).catch((e) => {
        console.warn('[酒保] 保存会话失败', e);
    });
    return true;
}

// 切到后台/冻结前立刻落盘（详见 bg-keepalive.js 顶部的说明）
onBgHide(flushSessionSaveNow);

/**
 * 存盘时该把哪个会话名写进记录。
 *
 * 主路一直是「`currentConversationTitle()` —— 从内存里第一条用户消息现推的前 36 字」。
 * 这么做有个后果：**任何刻意起的名字都会被下一次存盘覆盖回去**。
 * 实测过一次：自动命名让模型起好名 → 写进库里 → 两秒后这一轮收尾存盘，
 * 名字又变回"第一句话的开头"。人工改的名字同理。
 *
 * 所以判据放在记录上：`titleSource` 有值 = 这个名字是刻意写的（auto 回退 / model 模型 /
 * user 人工），存盘时原样留着；没有这个字段 = 老记录，照旧现推。
 * 不写这个字段的老记录行为一个字节都没变。
 */
function 存盘时要写的名字(cur, view) {
    const 有意 = cur && normalizeTitleSource(cur.titleSource) && String(cur.title || '').trim();
    if (有意) return String(cur.title);
    return currentConversationTitle(view);
}

/**
 * 把**指定这一条会话**的当前内容写回库。
 *
 * 为什么要有这个函数（而不是继续用 persistSession）：
 * 后台轮（见 runs.js）跑完那一刻，界面看的往往是**另一条**会话。persistSession 认的是
 * `OFAI.currentConversationId` + 全局那份 `OFAI.convHistory`，照它写就会把 A 的正文写进 B 的记录里。
 *
 * `view` 是那条会话的"会话态"（runs.js 的 Run 就行）；不传 = 写界面正在看的那条，
 * 也就是原来的 `persistSession()`。
 *
 * 载荷在**第一个 await 之前**同步取完（老版本就是这样），所以这里不存在"取的时候是 A、
 * 写的时候变成 B"的窗口。
 */
export async function persistSessionFor(convId, view) {
    const id = String(convId || '');
    if (!id) return { ok: false };
    const payload = snapshotSession(view || undefined);
    payload.updatedAt = Date.now();
    let savedTitle = '';
    // 未发送的本地草稿只更新内存：不访问服务器正文闸门、不标同步脏、不排账号推送。
    const draft = localDraftOf(id);
    if (draft) {
        const title = 存盘时要写的名字(draft, view || undefined);
        payload.title = title;
        savedTitle = title;
        updateLocalDraft(id, {
            session: payload,
            title,
            updatedAt: payload.updatedAt,
        });
        return { ok: true, localDraft: true };
    }
    // ⚠️ 最危险那条路就在这里（任务书失败模式 A）：这个函数把**内存里那份** session 整体
    // 写回记录。如果这条在本机还只是占位（正文没取回来），内存里那份就是空的/半截的，
    // 这一次 put 就会把"没有正文"写成"这条对话就是空的" —— 而它马上会被同步推上去。
    // 所以写之前先过单一闸门：取不回来就**抛错、一个字节都不写**。
    try { await ensureEntityBody('conversation', id); }
    catch (e) {
        // 失败必须响亮：既返回错误、又写进日志面板。**绝不**降级成"那就当它是空的写下去"。
        try { addLog('会话未保存：正文尚未从服务器下载', (e && e.message) || String(e)); } catch { /* 日志写不上不影响"没写"这件事本身 */ }
        return { ok: false, error: (e && e.message) || String(e), bodyMissing: true };
    }
    try {
        if (OFAI.idbAvailable) {
            await withStore('conversations', 'readwrite', async (store) => {
                const cur = await idbRequest(store.get(id));
                const finalTitle = 存盘时要写的名字(cur, view || undefined);
                const next = {
                    ...(cur || {
                        id,
                        workspaceId: (view && view.workspaceId) || OFAI.currentWorkspaceId,
                        createdAt: Date.now(),
                    }),
                    session: payload,
                    title: finalTitle,
                    updatedAt: Date.now(),
                };
                const storedSource = normalizeTitleSource(cur && cur.titleSource);
                if (storedSource) next.titleSource = storedSource;
                else delete next.titleSource;
                // 嵌套 session.title 也只留正式那一个名字，避免顶层短标题、里层首句长标题两套并存。
                payload.title = next.title;
                savedTitle = next.title;
                next.session = payload;
                store.put(next);
            });
            await touchWorkspace((view && view.workspaceId) || OFAI.currentWorkspaceId);
        } else {
            const cur = mem.conversations.get(id) || {
                id,
                workspaceId: (view && view.workspaceId) || OFAI.currentWorkspaceId,
                createdAt: Date.now(),
            };
            cur.session = payload;
            cur.title = 存盘时要写的名字(cur, view || undefined);
            payload.title = cur.title;
            savedTitle = cur.title;
            cur.updatedAt = Date.now();
            mem.conversations.set(cur.id, cur);
            try {
                localStorage.setItem(accountLocalKey('ofai_mem_' + cur.id), JSON.stringify({
                    id: cur.id,
                    workspaceId: cur.workspaceId,
                    title: cur.title,
                    ...(normalizeTitleSource(cur.titleSource) ? { titleSource: normalizeTitleSource(cur.titleSource) } : {}),
                    session: payload,
                    updatedAt: cur.updatedAt,
                }));
            } catch { /* quota */ }
        }
        persistPointer();
        afterMutate();
        /* 这条是**生成内容落盘的主路**（用户发一句、AI 回一段，最后都从这里写进库），
         * 而它走的是裸 `store.put`，不是 `putConversation` —— 所以早先这里**没有**通知同步侧。
         * 后果：开着漫游时，这一轮的内容不在"每步回写"（250 ms 合并）里，只剩"生成结束兜底"
         * 那一次；而那次又因为传错参数一直打空（见 generate.js 里那段注释）→
         * 用户看到"AI 最后一句要等下一次操作才上服务器"。这里补上和 putConversation 一样的通知。 */
        try { if (typeof OFAI.onEntityWrite === 'function') OFAI.onEntityWrite('conv', id); } catch { /* 通知不上不影响落库 */ }
        // 最近列表只更新**已经在里面**的那条，不做新增（新增是切对话时的事）。
        // 必须用这次真正保存下来的标题：titleSource=auto/model/user 时它是库里那个短标题，
        // 只有老记录才回退到第一楼前36字。过去这里直接 currentConversationTitle，会把刚保留的正式名写坏。
        const cid = id;
        const known = recentList().find((e) => e.id === cid);
        const title = cleanConvName(savedTitle);
        if (known && title && title !== known.name) noteRecentConversation(cid, title);
        return { ok: true };
    } catch (e) {
        console.warn('[酒保] persistSession', e);
        return { ok: false, error: e.message };
    }
}

/** 老入口：写界面正在看的那条会话（一行不改地走上面那条路）。 */
export async function persistSession() {
    return persistSessionFor(OFAI.currentConversationId, null);
}

export async function touchWorkspace(id) {
    if (!id) return;
    if (OFAI.idbAvailable) {
        await withStore('workspaces', 'readwrite', async (store) => {
            const cur = await idbRequest(store.get(id));
            if (!cur) return;
            cur.updatedAt = Date.now();
            store.put(cur);
        });
    } else {
        const w = mem.workspaces.get(id);
        if (w) { w.updatedAt = Date.now(); mem.workspaces.set(id, w); }
    }
}

/** 只把工作区记录整表读出来（不取正文、不做占位水合）。
 *
 * 为什么同步侧需要它：工作区记录只有名字和目录表，几百条也就几十 KB，而
 * `reconcileSyncMeta()` 刻意**不**核对工作区（"工作区就几条，不值当单独建索引"）。
 * 于是"本机有工作区、但 syncMeta 里没有它那一行"是正常状态（老库、或工作区从没走过
 * storePut）；按需索引若只信 syncMeta，就会把那几个工作区从清单里漏掉。
 * 直接把工作区整表读进来交给 `localEntityIndex` 最省事，也堵掉这一类漏项。
 */
/**
 * 每个工作区在本机有多少条会话。**只看索引键，不读任何记录正文。**
 *
 * 为什么需要：会话管理器的工作区列表以服务器分片索引为准，只读当前工作区那一片，
 * 其余显示"待读取"。于是一屏 5 个工作区全是"待读取"，用户看图第一反应是"数据没了"。
 * 本机其实知道每个工作区有多少条会话（conversations 表的 workspaceId 索引就是为此建的），
 * 数一遍只走键，代价可以忽略 —— 用它先把数字填上，展开后再用服务器那一片覆盖。
 */
export async function countConversationsByWorkspace() {
    const out = new Map();
    const bump = (ws) => {
        const k = String(ws == null ? '' : ws);
        out.set(k, (out.get(k) || 0) + 1);
    };
    try {
        if (!OFAI.idbAvailable) {
            for (const c of mem.conversations.values()) bump(c && c.workspaceId);
            return out;
        }
        const db = await openDb();
        await new Promise((resolve, reject) => {
            const tx = db.transaction('conversations', 'readonly');
            // openKeyCursor：cursor.key 是索引键（workspaceId），cursor.value 不读 —— 正是要的东西
            const req = tx.objectStore('conversations').index('workspaceId').openKeyCursor();
            req.onsuccess = () => {
                const cur = req.result;
                if (!cur) return;
                bump(cur.key);
                cur.continue();
            };
            req.onerror = () => reject(req.error);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
        });
    } catch { /* 数不出来就返回已收集到的部分，调用方会退回"待读取" */ }
    // 新建但还没发送的本地草稿也属于这个工作区的可见会话；它们只在内存，不在同步索引。
    for (const d of listAllLocalDrafts()) {
        const wsId = String(d.workspaceId || '');
        if (wsId) out.set(wsId, (out.get(wsId) || 0) + 1);
    }
    return out;
}

export async function dumpWorkspaces() {
    try {
        if (OFAI.idbAvailable) return (await withStore('workspaces', 'readonly', (store) => idbRequest(store.getAll()))) || [];
        return [...mem.workspaces.values()];
    } catch { return []; }
}

export async function listWorkspaces() {
    let list;
    if (OFAI.idbAvailable) {
        list = await withStore('workspaces', 'readonly', (store) => idbRequest(store.getAll()));
    } else {
        list = [...mem.workspaces.values()];
    }
    // 工作区记录里装着 `name`（用户看得见的名字）和 `dirs`（目录表）。清单条目里有 title，
    // 所以占位工作区的 name 也是对的 —— 但还是过一遍闸门：一次请求换"列表里的名字一定是
    // 服务器上那份真的"，比"看起来对但可能差一个字段"便宜。取不到就如实抛错（不静默用占位顶）。
    //
    // `__ofaiSkipWorkspaceEagerHydrate`（测试台反向对照，生产永不设置）：
    // 这个函数被启动流程反复调用（bindWorkspaceFromSettings 等），所以它会把**每个**占位
    // 工作区都顺手取回来。工作区实体很小（一条几十字节），这个代价可以接受；但测试台要能量出
    // "光启动到底下了什么"，留这个开关把这一条单独摘出去量。
    const skipHydrate = !!globalThis.__ofaiSkipWorkspaceEagerHydrate;
    const eagerWsId = String(OFAI.currentWorkspaceId || OFAI.settings.lastWorkspaceId || '');
    const out = [];
    const failed = [];
    for (const w of (list || [])) {
        if (!w) continue;
        // ⚠️ 只给**当前工作区**取正文，别的占位工作区原样列出。
        // 为什么改：原来对每个占位工作区都 await 一次 ensureEntityBody，而且是串行的。
        // 实测在有 121 个工作区的账号上，光"列出工作区"就发了 50~60 个正文请求
        // （栈：listWorkspaces → ensureEntityBody → fetchPlaceholderBody），
        // 每个一次往返、60~340ms 抖动 —— 光这一步就能吃掉十几秒。
        // 列表要显示的名字在占位记录里本来就有（清单条目带着）；真需要正文的是"打开它"，
        // 那一步有自己的闸门会去取。
        const isEagerOne = eagerWsId && String(w.id) === eagerWsId;
        if (!isPlaceholderRecord(w) || skipHydrate || !isEagerOne) { out.push(w); continue; }
        try {
            // eslint-disable-next-line no-await-in-loop
            const full = await ensureEntityBody('workspace', w.id);
            if (full) out.push(full);
        } catch (e) {
            // 一条取不回来不能让**整张列表**变空（以前就是这样：侧栏下拉框一片空白、日志里什么都没有）。
            // 这条照旧以占位记录列出（名字来自清单，只用于显示）；读写它时闸门仍会如实报错，不会被当成空的写回去。
            failed.push({ w, e });
            out.push(w);
        }
    }
    if (failed.length) {
        const sig = failed.map((f) => String(f.w.id)).join(',');
        if (sig !== ST.lastWorkspaceHydrateFailSig) {
            ST.lastWorkspaceHydrateFailSig = sig;
            try {
                addLog('有 ' + failed.length + ' 个工作区的内容没能从服务器取回（列表里照常显示，打开时会再试）',
                    failed.slice(0, 3).map((f) => String((f.e && (f.e.detail || f.e.message)) || f.e)).join('；'));
            } catch { /* 日志写不上不影响列表 */ }
        }
    }
    return out;
}

export async function getWorkspace(id) {
    if (!id) return null;
    // 和 getConversation 同一个闸门：工作区的正文里装着 name / dirs，占位记录不返回给读方。
    return ensureEntityBody('workspace', id);
}

export async function createWorkspace(name) {
    // 有 id 的那个新工作区（导入按 id 恢复）与"本机新建"在**数据形状上必须完全一样**，
    // 否则恢复出来的工作区在读的一方看来就比别人少一个字段（dirs 之类的判据是按形状来的）。
    // 所以创建那一份只写在这里一处，两边共用；区别只在 id 由谁定。
    const ws = makeWorkspaceRecord(name, uid('ws'));
    await putWorkspaceRecord(ws);
    return ws;
}

/** 新建工作区那条路默认的 id 形状：`ws_xxxx`。导入恢复时用的是**文件里那个 id**。 */
export function makeWorkspaceRecord(name, id) {
    return {
        id: String(id),
        name: String(name || '新工作区').trim() || '新工作区',
        createdAt: Date.now(),
        updatedAt: Date.now(),
    };
}

export async function putWorkspaceRecord(ws, opts = {}) {
    // 工作区这一路没走 storePut（它的写入历史比"store 结构闸"还早），所以序号戳手动盖：
    // 工作区也是账号同步实体，没有 rev 的话"删除之后重建的同 id 工作区"会被旧墓碑压死。
    // "同 id 重建"现在有了第二条路（导入按文件里的 id 恢复），所以这一戳比以前更要紧。
    stampSeq(ws);
    if (OFAI.idbAvailable) {
        await withStore('workspaces', 'readwrite', (store) => { store.put(ws); });
    } else {
        mem.workspaces.set(ws.id, ws);
    }
    // 单个小记录走快路并自行在失败时排整包兜底；只有批量导入恢复仍直接排一次整包。
    if (opts && opts.fullBackup) afterMutate();
    else afterWorkspaceMutate(ws.id);
}

/**
 * 按**文件里给定的 id** 建一个工作区。**只在 `importOfaiObject` 里、而且已经确认本机没有这个
 * id 之后**才允许调用 —— 它是"恢复"而不是"新建"：id 由调用方给，本模块不做去重。
 * 重复 id 会造成"悄悄覆盖掉别人那份工作区"，所以这个判断的责任放在唯一那个调用点上，
 * 那里也顺手记了日志（哪个分支走的路，日志里看得见）。
 */
export async function restoreWorkspace(id, name) {
    const ws = makeWorkspaceRecord(name, id);
    await putWorkspaceRecord(ws, { fullBackup: true });
    return ws;
}

export async function renameWorkspace(id, name) {
    const ws = await getWorkspace(id);
    if (!ws) throw new Error('工作区不存在');
    ws.name = String(name || '').trim() || ws.name;
    ws.updatedAt = Date.now();
    stampSeq(ws);
    if (OFAI.idbAvailable) await withStore('workspaces', 'readwrite', (store) => { store.put(ws); });
    else mem.workspaces.set(id, ws);
    if (OFAI.currentWorkspaceId === id) OFAI.currentWorkspaceName = ws.name;
    afterWorkspaceMutate(id);
    return ws;
}

export async function deleteWorkspace(id) {
    // 正在跑的那一轮所有文件读写都在当前工作区里，删它等于把脚下这块地抽掉
    if (runActive() && id === OFAI.currentWorkspaceId) {
        throw new Error('这个工作区里还有一轮在跑：先停止它或等它结束，再删工作区。');
    }
    const convs = await listConversations(id);
    const files = await listWorkspaceFiles(id);
    const persistedConvs = convs.filter((c) => !isLocalDraft(c.id));
    dropLocalDraftsForWorkspace(id);
    // ── 删除墓碑（计划 §4）：工作区**和它下面的每一条**都要记 ────────────────────
    // 为什么不能只记工作区那一条（第一版就是这么写的，测试台把它抓出来了）：
    // 应用侧是按 kind 分别判的，工作区墓碑只会让对端的工作区记录消失，而它下面的会话/文件
    // 在清单里还在、在对端也还在 —— 于是对端只剩一堆**孤儿记录**（在界面上按工作区过滤时
    // 看不见，但占着库、还能被导出/自检数出来）。所以逐条记，与"一条条删文件"完全一致。
    //
    // 号上有个必须守住的顺序：**子项的号要 ≥ 工作区自己的号**。反过来的话，
    // 对端拿到墓碑后工作区被删了、子项却因为"rev > 墓碑"被放行 —— 一样是孤儿。
    // 做法：**一次** recordTombstones 把工作区与它的子项一起记 —— 它内部的 `need` 取
    // `max(基线, 该条的 rev)`，而基线是一次 takeSeq 出来的**同一个号**，
    // 所以"工作区与子项同号、且都 ≥ 工作区自己的 rev"。分两次记就会破掉这条
    // （第二遍的基线更小，子项反而低于工作区）。
    // ⚠️ 子项**不需要读正文**：这里只用它们的元数据（路径 + rev），
    // 而工作区记录自己的 rev 要读一次（它是判据里那条工作区记录自己的号）。
    try {
        const wsRec = await readWorkspaceRaw_(String(id));
        const list = [{ kind: 'workspace', id: String(id), rev: entityRevOf(wsRec) }];
        persistedConvs.forEach((c) => list.push({ kind: 'conversation', id: String(c.id), rev: entityRevOf(c) }));
        files.forEach((f) => list.push({ kind: 'file', id: fileEntityKey(f.workspaceId != null ? f.workspaceId : id, f.path), rev: entityRevOf(f) }));
        recordTombstones(list);
    } catch { /* 墓碑记不上不影响删除本身（只是这次删除暂时传不出去） */ }
    if (OFAI.idbAvailable) {
        await withStore('conversations', 'readwrite', async (store) => {
            for (const c of persistedConvs) store.delete(c.id);
        });
        await withStore('files', 'readwrite', async (store) => {
            for (const f of files) store.delete(f.id);
        });
        await withStore('workspaces', 'readwrite', (store) => { store.delete(id); });
    } else {
        persistedConvs.forEach((c) => mem.conversations.delete(c.id));
        files.forEach((f) => mem.files.delete(memFileKey(id, f.path)));
        mem.workspaces.delete(id);
    }
    afterMutate();
}

// 会话列表。
//
// ⚠️ 这里绝不能再用 index('workspaceId').getAll(wsId)：那是把一个工作区的每一条会话
// 连同它的完整正文一起物化。2026-12-06 两份 trace 里堆冲到 3.7 GB、酒保最热的帧
// 就是这一次读取的 onsuccess（7.9~8.9 秒），而侧栏每次重画都要调这个函数一次 ——
// 「打开一会儿就 Out of Memory」和「过一会儿卡一下」是同一个源头。
//
// 现在：游标逐条读，读一条就只留列表要用的那几个字段（正文立刻放掉），排好序返回。
// 要正文的调用方走 getConversation(id)（一次只取一条）。
// 只有工作区导出那种确实要全部正文的地方传 { withBodies: true }。
function slimConversation(rec) {
    const hist = (rec && rec.session && Array.isArray(rec.session.convHistory)) ? rec.session.convHistory : null;
    return {
        id: rec.id,
        workspaceId: rec.workspaceId,
        title: rec.title || recoveredConversationTitle(rec),
        createdAt: rec.createdAt,
        // 旧记录的时间为 0 时用确定性回退值显示/排序，不拿当前时刻伪造“刚刚修改”。
        updatedAt: recoveredConversationUpdatedAt(rec),
        rev: rec.rev,
        digest: rec.digest,
        // 跳转声明表很小，而且启动绑定时要读（原来就是从这儿拿的）
        jumpDecl: rec.jumpDecl,
        // 楼层数：列表/管理器要显示"几条消息"，正文不跟着返回也得给得出来
        messageCount: hist ? hist.length : undefined,
        // 占位记录（正文还没取回本机）如实标出来，别让它长得像"这条会话是空的"
        bodyMissing: (rec.bodyMissing === true || rec.session === undefined) ? true : undefined,
    };
}

/**
 * 这个工作区有几条会话 —— 只数数，**不读记录**。
 *
 * 为什么要单独一个函数：侧栏顶部那行「工作区名 · N 条」以前是拿 listConversations 的
 * 长度算的，而那条路要遍历整个工作区的记录（手机上一条会话正文几 MB，实测 120 条 610 ms）。
 * 索引的 count() 是数据库自己数的，一个字节的正文都不进 JS 堆。
 */
export async function countConversations(workspaceId) {
    const wsId = workspaceId || OFAI.currentWorkspaceId;
    if (!wsId) return 0;
    const draftsN = listLocalDrafts(wsId).length;
    if (OFAI.idbAvailable) {
        try {
            return await withStore('conversations', 'readonly', async (store) =>
                (await idbRequest(store.index('workspaceId').count(IDBKeyRange.only(wsId)))) + draftsN);
        } catch { return 0; }
    }
    let n = 0;
    for (const c of mem.conversations.values()) if (c && c.workspaceId === wsId) n += 1;
    return n + draftsN;
}

export async function listConversations(workspaceId, opts) {
    const wsId = workspaceId || OFAI.currentWorkspaceId;
    if (!wsId) return [];
    const 要正文 = !!(opts && opts.withBodies);
    const drafts = listLocalDrafts(wsId).map((d) => (要正文 ? d : slimConversation(d)));
    if (OFAI.idbAvailable) {
        const stored = await withStore('conversations', 'readonly', async (store) => {
            const all = await new Promise((resolve, reject) => {
                const out = [];
                const req = store.index('workspaceId').openCursor(IDBKeyRange.only(wsId));
                req.onsuccess = () => {
                    const cur = req.result;
                    if (!cur) { resolve(out); return; }
                    const v = cur.value;
                    // 关键：这里就把正文丢掉，数组里永远只躺着元数据
                    out.push(要正文 ? v : slimConversation(v || {}));
                    cur.continue();
                };
                req.onerror = () => reject(req.error || new Error('IndexedDB 失败'));
            });
            return all || [];
        });
        return stored.concat(drafts).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    }
    return [...mem.conversations.values()]
        .filter((c) => c.workspaceId === wsId)
        .map((c) => (要正文 ? c : slimConversation(c)))
        .concat(drafts)
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export async function getConversation(id) {
    if (!id) return null;
    const draft = localDraftSnapshot(id);
    if (draft) { normalizeConversationMeta(draft); return draft; }
    // 按需拉正文的**单一闸门**（计划 §3）：占位记录在这里被换成"正文真的取回来了"的那一份。
    // 接在这一层而不是各个调用点：getConversation 是所有"读某条会话正文"的必经地。
    // 取不回来时它会抛错（绝不会返回一份"看起来是空的"会话去冒充）。
    const rec = await ensureEntityBody('conversation', id);
    // 旧版本曾留下 updatedAt:0 / 标题缺失的会话。读到时补全真实时间与标题并落回本机，
    // 让 putConversation 正常通知同步侧；只修缺失元数据，已有时间和消息正文一律不动。
    if (normalizeConversationMeta(rec)) {
        try { await putConversation(rec); } catch { /* 补不上也不影响这次读取 */ }
    }
    return rec;
}

export async function createConversation(workspaceId, title) {
    const conv = {
        id: uid('cv'),
        workspaceId,
        title: title || '新对话',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        session: createEmptySession(),
    };
    if (OFAI.idbAvailable) {
        await withStore('conversations', 'readwrite', (store) => { storePut(store, conv); });
    }     else {
        stampSeq(conv);
        mem.conversations.set(conv.id, conv);
    }
    afterMutate();
    return conv;
}

/**
 * 把一条内存草稿正式变成会话：第一次发送提交用户消息后调用，沿用同一个 id。
 * 只有 IndexedDB storePut 成功后才从草稿表摘除；失败时草稿仍留在内存，下一次发送可重试。
 * 这是唯一会让“新建会话”出现在账号同步索引里的入口。
 */
export async function materializeLocalDraft(id, view) {
    const key = String(id || '');
    const draft = localDraftOf(key);
    if (!draft) return { ok: true, already: true };
    const payload = snapshotSession(view || undefined);
    payload.updatedAt = Date.now();
    const now = payload.updatedAt;
    const title = 存盘时要写的名字(draft, view || undefined);
    const titleSource = normalizeTitleSource(draft.titleSource);
    payload.title = title;
    const next = {
        id: draft.id, workspaceId: draft.workspaceId,
        title,
        createdAt: draft.createdAt || now, updatedAt: now, session: payload,
    };
    if (titleSource) next.titleSource = titleSource;
    try {
        if (OFAI.idbAvailable) {
            await withStore('conversations', 'readwrite', (store) => { storePut(store, next); });
        } else {
            stampSeq(next);
            mem.conversations.set(next.id, next);
            try { localStorage.setItem(accountLocalKey('ofai_mem_' + next.id), JSON.stringify({ ...next, localDraft: false })); } catch { /* quota */ }
        }
    } catch (e) {
        return { ok: false, error: (e && e.message) || String(e), localDraft: true };
    }
    // 先把落库记录准备好再摘草稿；两步之间即使页面崩了，重载也只会看到已发送的用户消息，不会双份。
    dropLocalDraft(key);
    try { persistPointer(); } catch { /* ignore */ }
    try { await touchWorkspace(next.workspaceId); } catch { /* 工作区时间戳次要 */ }
    afterMutate();
    try { if (typeof OFAI.onEntityWrite === 'function') OFAI.onEntityWrite('conv', String(next.id)); } catch { /* ignore */ }
    return { ok: true, already: false, conversation: next };
}

/**
 * 只改一条会话的标题元数据，供自动命名/人工改名写回。
 *
 * 不能再走「先 getConversation 取整条 → 等模型几秒 → putConversation 整条写回」：
 * 模型回来时旧副本里的 session 可能已经不是最新正文，整条 put 会覆盖期间保存的进度。
 * 这里在**同一个读写事务里**重新读当前记录、核对期望旧名，只动 title/titleSource/updatedAt。
 * 草稿还在内存表时只改草稿本体（不再往正式表写一份被草稿影子遮住的记录）。
 *
 * @returns {{ok:boolean, same?:boolean, localDraft?:boolean, reason?:string, id?:string, title?:string, titleSource?:string, updatedAt?:number}}
 */
export async function setConversationTitle(id, opts = {}) {
    const key = String(id || '');
    if (!key) return { ok: false, reason: 'missing-id' };
    const title = String(opts.title == null ? '' : opts.title);
    const source = normalizeTitleSource(opts.titleSource);
    if (!title) return { ok: false, reason: 'empty-title' };
    if (!source) return { ok: false, reason: 'bad-source' };
    const hasExpected = opts.expectedTitle !== undefined;
    const expected = hasExpected ? String(opts.expectedTitle == null ? '' : opts.expectedTitle) : '';
    const now = Date.now();
    const rank = (s) => s === 'user' ? 3 : (s === 'model' ? 2 : (s === 'auto' ? 1 : 0));
    const draft = localDraftOf(key);
    if (draft) {
        if (hasExpected && String(draft.title || '') !== expected) return { ok: false, reason: 'changed', title: String(draft.title || '') };
        const oldSource = normalizeTitleSource(draft.titleSource);
        if (String(draft.title || '') === title && oldSource === source) return { ok: false, same: true, localDraft: true, title, updatedAt: Number(draft.updatedAt) || 0 };
        // 人工名最高；同一标题下也不能把已有保护来源改弱（model 不被迟到的 auto 回退、user 不被自动/模型覆盖）。
        if (oldSource && rank(source) < rank(oldSource)) return { ok: false, reason: 'source-downgrade' };
        draft.title = title;
        draft.titleSource = source;
        draft.updatedAt = now;
        return { ok: true, localDraft: true, id: key, title, titleSource: source, updatedAt: now };
    }
    let result = { ok: false, reason: 'missing' };
    if (OFAI.idbAvailable) {
        await withStore('conversations', 'readwrite', async (store) => {
            const cur = await idbRequest(store.get(key));
            if (!cur) { result = { ok: false, reason: 'missing' }; return; }
            const currentTitle = String(cur.title || '');
            if (hasExpected && currentTitle !== expected) { result = { ok: false, reason: 'changed', title: currentTitle }; return; }
            const oldSource = normalizeTitleSource(cur.titleSource);
            if (currentTitle === title && oldSource === source) {
                result = { ok: false, same: true, id: key, title: currentTitle, updatedAt: Number(cur.updatedAt) || 0 };
                return;
            }
            if (oldSource && rank(source) < rank(oldSource)) { result = { ok: false, reason: 'source-downgrade', title: currentTitle }; return; }
            cur.title = title;
            cur.titleSource = source;
            cur.updatedAt = now;
            store.put(cur);
            result = { ok: true, id: key, title, titleSource: source, updatedAt: now };
        });
    } else {
        const cur = mem.conversations.get(key);
        if (!cur) {
            result = { ok: false, reason: 'missing' };
        } else {
            const currentTitle = String(cur.title || '');
            const oldSource = normalizeTitleSource(cur.titleSource);
            if (hasExpected && currentTitle !== expected) result = { ok: false, reason: 'changed', title: currentTitle };
            else if (currentTitle === title && oldSource === source) result = { ok: false, same: true, id: key, title: currentTitle, updatedAt: Number(cur.updatedAt) || 0 };
            else if (oldSource && rank(source) < rank(oldSource)) result = { ok: false, reason: 'source-downgrade', title: currentTitle };
            else {
                cur.title = title;
                cur.titleSource = source;
                cur.updatedAt = now;
                stampSeq(cur);
                result = { ok: true, id: key, title, titleSource: source, updatedAt: now };
            }
        }
    }
    if (result.ok) {
        afterMutate();
        try { if (typeof OFAI.onEntityWrite === 'function') OFAI.onEntityWrite('conv', key); } catch { /* 通知不上不影响落库 */ }
    }
    return result;
}

/**
 * 写回一条会话（标脏、会触发同步推送）。
 *
 * 为什么要有这个导出：原来"改会话内容"没有对外入口 —— createConversation 只能建空的，
 * getConversation 拿到的是读出来的副本，改完写不回去。测试台要做"造一条超过 512KB 的
 * 会话、走限制体积的反代推上去"这种验证，缺的正是这一步。
 * 实现跟 createConversation 内部完全一致，走同一个 withStore + storePut。
 */
export async function putConversation(rec) {
    if (!rec || rec.id == null) throw new Error('putConversation：缺少 id');
    if (OFAI.idbAvailable) {
        await withStore('conversations', 'readwrite', (store) => { storePut(store, rec); });
    } else {
        stampSeq(rec);
        mem.conversations.set(String(rec.id), rec);
    }
    afterMutate();
    // 每步回写：会话一落库就通知同步侧（同步侧自己合并 250 ms，不会每次生成都跑一遍全库）
    try { if (typeof OFAI.onEntityWrite === 'function') OFAI.onEntityWrite('conv', String(rec.id)); } catch { /* 通知不上不影响落库 */ }
    return rec;
}

export async function deleteConversation(id) {
    // 正在跑的那条不许删：删掉之后这一轮的落盘、撤回、代理回写全都没地方去。
    // 判据按**这条会话自己**有没有一轮在跑（runs.js）：后台跑着的那条也照此挡住，
    // 而不是只护着"界面正在看的那条"。
    if (runForConv(id) || (runActive() && id === OFAI.currentConversationId)) {
        throw new Error('这条对话正在跑（或还有后台代理在跑），先停止它或等它结束再删。');
    }
    if (isLocalDraft(id)) {
        dropLocalDraft(id);
        OFAI.queuedSends = (OFAI.queuedSends || []).filter((q) => q && q.conversationId !== id);
        return true;
    }
    // ── 删除前必须先取回正文（计划 §3 的报告特别提醒的那一条）──────────────────
    // 为什么：这一轮开始会为本机删除记**墓碑**，而判据是"这条记录的 rev"。
    // 对一条**占位记录**（正文按需拉取，本机只有元数据）来说：
    //   · 它的 rev 是从清单里抄来的，本机并没有真的读过它；
    //   · 删除之后如果用户按了撤销、或者去翻日志/预览，拿到的会是一条"本机从来没有过正文"的
    //     空记录 —— 而墓碑已经把服务器上那份也标记成删除了。
    // 所以闸门放在**删除之前**：取不回来就**如实抛错**、一个字节都不删（绝不静默删掉一条
    // 本机从没读到过的内容）。取回来之后它就不是占位记录了，rev 也就是本机真实的号。
    const live = await ensureEntityBody('conversation', id);
    if (live) recordTombstones([{ kind: 'conversation', id: String(id), rev: entityRevOf(live) }]);
    if (OFAI.idbAvailable) {
        await withStore('conversations', 'readwrite', (store) => { store.delete(id); });
    } else {
        mem.conversations.delete(id);
    }
    forgetPlaceholder('conversation', id);
    // 排队发送里指向这条的条目一起清掉，免得等会儿放行时发进一条已删除的对话
    OFAI.queuedSends = (OFAI.queuedSends || []).filter((q) => q && q.conversationId !== id);
    afterMutate();
}

/**
 * 只给“服务器索引有、正文已确认不存在”的悬空会话条目用：记墓碑撤索引，不伪造一份可读正文。
 * 调用方必须先得到 EntityBodyMissingError（或服务端明确 404）；网络超时/无权限不能走这里，
 * 否则会把只是暂时取不到的真正文删掉。真实可读会话仍必须走 deleteConversation 的取回校验。
 */
export async function retireMissingConversationIndexEntry(id, rev = 0) {
    const key = String(id || '');
    if (!key) throw new Error('缺少要撤回的会话 id');
    if (runForConv(key) || (runActive() && key === OFAI.currentConversationId)) {
        throw new Error('这条对话正在跑（或还有后台代理在跑），不能撤回它的索引项。');
    }
    recordTombstones([{ kind: 'conversation', id: key, rev: Math.max(0, Number(rev) || 0) }]);
    if (OFAI.idbAvailable) await withStore('conversations', 'readwrite', (store) => { store.delete(key); });
    else mem.conversations.delete(key);
    forgetPlaceholder('conversation', key);
    OFAI.queuedSends = (OFAI.queuedSends || []).filter((q) => q && q.conversationId !== key);
    afterMutate();
}
