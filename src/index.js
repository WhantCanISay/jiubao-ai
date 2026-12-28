/*
 * 酒保 — SillyTavern 前端扩展
 * Copyright (C) 2026 WhantCanISay
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * 本程序是自由软件：你可以依照 GNU Affero General Public License 第 3 版的条款
 * 使用、研究、修改和再分发。随包 LICENSE 是官方英文原文；如本说明与 LICENSE 有出入，以 LICENSE 为准。
 *
 * 分发修改版、或让用户通过网络使用修改版时，请履行 AGPL 的源码提供、保留声明和相同许可义务。
 * 第三方地址、数据存储等说明在插件里的「关于」页：
 * 设置 → 关于 → 打开关于页（代码里是 ui/about.js）。
 */
import { installPageHelpers, ofaiSaveLocal } from './export-intercept.js';
import { installKeepAlive, keepAliveStats, onBgHide, onBgResume, setBusyProbe } from './bg-keepalive.js';
import { applyResumeIfAny, confirmSettingsStore, ensureWorkspaceReady, loadSettings, scheduleSessionSave } from './persist.js';import { wireAccountSyncFocus } from './account-sync.js';
import { currentChatKey, refreshCapabilities } from './env.js';
import { refreshCollabPreference } from './collab-preference.js';
import { syncChannels, channelStatus, routeFor } from './channels.js';
import { getCtx, OFAI, pushSystemCard } from './state.js';
import { bootCrashStreak, bootMark, bootTracePrev, bootTracePrevClear, heapNow, heapPressure, lowMemoryMode, safeBootMode, setLowMemoryMode, whenIdle } from './low-memory.js';
import { applyDarkMode } from '../ui/dom.js';
import { createFloatingBtn } from '../ui/float-btn.js';
import { installFloatStatus } from '../ui/float-status.js';
import { installNotificationSound } from '../ui/sound.js';
import { installSwipeToOpenManager, primeSessionManagerCache, primeSessionVeil } from '../ui/session-manager.js';
import { installSwipeToOpenFiles, installSwipePreview } from '../ui/file-drawer.js';
import { installHorizontalSwipeGuard } from '../ui/swipe-guard.js';
import { addLog, setStatus } from '../ui/log.js';
import { installJumpClicks } from '../ui/jump.js';
import { createSidebar, refreshSidebarSession } from '../ui/sidebar.js';
import { pauseRunningTicker, resumeRunningTicker } from '../ui/conversation.js';
import { pauseWaitTickerForBackground, resumeWaitTickerForBackground } from './generate.js';
import { renderTodoBar } from '../ui/todos.js';
import { restoreWatchesAfterLoad, tavernChatChangedForWait } from './wait.js';
import { installSelectInsert } from './select-insert.js';
import { installEjsBridge, watchEjsNoticeReadiness } from './ejs-support.js';
import { maybeShowFirstRun } from '../ui/onboarding.js';
import { BUILD, installPerfLongTask, perfPrint, perfReset, perfSnapshot } from './perf.js';
import { installOfaiHashRoutes, syncCurrentConversationToHash } from '../ui/hash-boot.js';
import { parseOfaiHash } from '../ui/hash-router.js';

let wired = false;
let settingsReadyWired = false;

/**
 * 首次使用判定不能靠“等了几秒还没有存档”猜。宿主的设置加载完成事件才是权威信号；
 * 事件到得晚只说明网络/设备慢，不代表用户是新装。没有事件接口的旧宿主/测试桩返回
 * false，由 init 的兼容兜底继续处理；真实宿主有事件时，固定计时器不再能独自认定新装。
 */
function wireHostSettingsReady() {
    if (settingsReadyWired) return true;
    let ctx = null;
    try { ctx = getCtx(); } catch { return false; }
    const src = ctx && ctx.eventSource;
    const types = (ctx && ctx.eventTypes) || {};
    if (!src || typeof src.on !== 'function') return false;
    const names = [...new Set([
        types.EXTENSION_SETTINGS_LOADED, types.SETTINGS_LOADED,
        'extension_settings_loaded', 'settings_loaded',
    ].filter((n) => typeof n === 'string' && n))];
    if (!names.length) return false;
    let registered = false;
    const onReady = () => {
        try {
            const r = confirmSettingsStore({ hostReady: true });
            if (r && r.stored) applyDarkMode();
        } catch { /* 读取失败保持原有状态，不让事件回调抛回宿主 */ }
        try { maybeShowFirstRun().catch(() => { /* 提醒失败不影响启动 */ }); } catch { /* ignore */ }
    };
    for (const name of names) {
        try { src.on(name, onReady); registered = true; } catch { /* 换下一个事件名 */ }
    }
    settingsReadyWired = registered;
    return registered;
}

/**
 * 后台保活的接线（详见 bg-keepalive.js）：
 *  · 告诉它"什么算有活干" —— 有活时它会持一把 Web Lock，换"后台不被冻结"
 *    （冻结会连网络回调和 promise 一起停住，AI 流式输出会直接卡死）。
 *  · 切后台时把两个纯观感的计时器停掉：它们一直跑会把"整页定时器链"拉长，
 *    把整页拖进浏览器"1 次/分钟"那一档。
 *  · 回前台时接着跑，并用大白话说明后台期间发生了什么。
 */
function wireKeepAlive() {
    setBusyProbe(() => !!(
        OFAI.isGenerating
        || OFAI.pendingAsk
        || (OFAI.watchRules || []).some((r) => r && !r.cancelled)
        || (OFAI.workers || []).some((w) => w && w.status === 'running')
    ));

    onBgHide(() => {
        pauseWaitTickerForBackground();
        pauseRunningTicker();
        if (keepAliveStats().busy) {
            addLog('标签页已切到后台', '运行中的任务会继续；浏览器可能限制后台定时器，触发频率最低可降至 1 次/分钟。'
                + '待保存的进度已写入磁盘；回到前台后会立即补做到期操作。');
        }
    });

    onBgResume(() => {
        resumeWaitTickerForBackground();
        resumeRunningTicker();
        const s = keepAliveStats();
        if (s.hiddenForMs > 3000) {
            addLog('标签页已回到前台', '在后台停留了 ' + Math.round(s.hiddenForMs / 1000) + ' 秒；到期的等待、超时和保存操作已补做。');
        }
        if (s.discarded) {
            addLog('标签页曾被浏览器回收', '浏览器曾在后台卸载此页面，以节省内存或电量。'
                + '如需减少后台卸载，可将本站加入浏览器的「永不休眠」或「始终活动」名单。');
        }
    });
}

export async function onChatChanged(payload) {
    OFAI.boundChatId = currentChatKey();
    tavernChatChangedForWait(payload);    refreshSidebarSession({ tavernOnly: true });
    applyDarkMode();
    addLog('已切换酒馆聊天，酒保工作区保持不变', OFAI.boundChatId || '(空)');
}

async function onBranchCreated() {
    addLog('酒馆分支已创建，酒保会话未复制', '');
}

function wireEvents() {
    if (wired) return;
    const ctx = getCtx();
    const src = ctx.eventSource;
    const types = ctx.eventTypes || {};
    if (src && types.CHAT_CHANGED) {
        src.on(types.CHAT_CHANGED, (payload) => { onChatChanged(payload); });
    }
    if (src && types.CHAT_BRANCH_CREATED) {
        src.on(types.CHAT_BRANCH_CREATED, (payload) => { onBranchCreated(payload); });
    }
    wired = true;
}

/**
 * 启动时把"上次打开的对话 + 它的滚动进度"接回来；本机没有就按规矩从服务器拉一次。
 *
 * 为什么单独一个函数、而且**不 await**：
 *   · 这里面可能的拉取是一次网络往返（还有 15 秒上限），await 它会把"侧栏出现"拖到网络之后；
 *   · 它只影响"停在哪儿"和"提示什么"，不影响插件能不能用 —— 晚几百毫秒恢复是可接受的，
 *     卡住不出现是不可接受的。
 *
 * 顺序上刻意放在 ensureWorkspaceReady() + applyResumeIfAny() **之后**：
 *   ① ensureWorkspaceReady 里面本来就有一次正常的账号同步（reconcileAccount），
 *      那条路如果已经把对话拉回来了，这里就不需要再拉（pullOnceForRecovery 会如实说"不需要拉"）；
 *   ② applyResumeIfAny 可能会按那张"刷新后续跑"的卡切到它记的那条对话 —— 我们要恢复的是
 *      **它切完之后**真正打开的那条，排在它后面读指针才不会读到过期的那条。
 *   ③ 侧栏的滚动恢复走的是 ui/conversation.js 注册的钩子，那次可能发生在 DOM 还不存在的时候，
 *      那时它是空操作；这里这次会补上（以及建侧栏时渲染路径还会再试一次）。
 */
async function applyResumePosIfAny() {
    try {
        const mod = await import('./persist.js');
        const r = await mod.recoverResumePosition();
        if (r.reason) addLog('正在恢复上次打开的对话', r.reason);
        if (r.missing || r.progressBad) {
            // 只有"本机确实缺东西"才提示到状态栏，正常"直接恢复成功"不打扰用户。
            setStatus(r.resolved
                ? (r.pulled ? '已从服务器找回上次打开的对话' : '已恢复上次打开的对话')
                : '未能恢复上次打开的对话', r.resolved ? '#999' : '#e0a030');
        }
    } catch (e) {
        // 这里出错绝不能让启动挂掉：恢复进度是锦上添花，插件本身照常用。
        addLog('未能恢复上次打开的对话，仍可继续使用', (e && e.message) || String(e));
    }
}

export async function init() {
    // 启动阶段留痕：手机端"加载完就崩"，变量和 console 都留不下来，只有这一条线还在。
    bootMark('init:start', heapNow() || undefined);
    // 极简启动（自动：连续两次加载没走到 ready；也可在设置里手动开）
    const 极简 = safeBootMode();
    OFAI.safeBoot = 极简;
    if (极简) {
        console.warn('[酒保] 极简启动：跳过预热/清理/实时镜像/上传');
        try { addLog('本次以极简方式启动（上一次加载没走完）', '已跳过预热、副本清理、实时镜像与后台上传。确认能正常打开后，去 设置 → 通用 → 性能 点「恢复常规启动」。'); } catch { /* ignore */ }
    }
    refreshCapabilities();
    const hostSignalsSettingsReady = wireHostSettingsReady();
    loadSettings();
    // 启动顺序兜底：这个扩展的 init 有时跑在酒馆把设置读进来之前（2026-11-21 事故：
    // 那一次空手上阵，出厂值把用户 64 项设置写成了 53 项）。3 秒后再确认一次 ——
    // 到了就正常读进来并刷新界面偏好；真没有才按全新安装处理。在那之前不允许写盘。
    setTimeout(() => {
        try {
            // 有宿主加载完成事件时，计时器到点只读“已经存在的存档”；仍没有条目就继续等。
            // 没有事件接口的旧宿主才允许兼容地按“真的没有”处理，不能拿固定3秒猜真实宿主。
            const r = confirmSettingsStore(hostSignalsSettingsReady ? {} : { hostReady: true });
            if (r.stored) {
                applyDarkMode();
                try { addLog('已重新读取启动后才加载的酒馆设置', '启动顺序兼容处理'); } catch { /* ignore */ }
            }
        } catch { /* 兜底失败不影响使用 */ }
        // 设置真正到位后再决定：新安装→两页引导（提示词模板提醒并入最后一页）；老用户→维持原提醒。
        try { maybeShowFirstRun().catch(() => { /* 提醒失败不影响启动 */ }); } catch { /* ignore */ }
    }, 3000);
    // 通路层：前端能力上面那行已经静态查完了（零请求）。这里补后端那一半 ——
    // 读一次 /version 拿「分支名 + 提交号」，指纹跟上次一样就直接用设置里存的那份，
    // 不一样才重算。**不 await**：启动不该因为这件事慢下来，而它只影响"走哪条路"的判断，
    // 在它回来之前 routeFor() 用的是设置里那份（or 表里的静态结论），不会走错。
    syncChannels().catch(() => { /* 通路层失败不影响扩展本身 */ });
    applyDarkMode();
    installKeepAlive();
    wireKeepAlive();
    installSelectInsert();
    installJumpClicks();   // 正文里那些"点击前往"的芯片（见 ui/jump.js）
    installPageHelpers();
    createFloatingBtn();
    installFloatStatus();   // 球上的"正在生成 / 等待你的操作"两个状态
    installNotificationSound(); // AI 全部停下 / 挂起提问或等确认时响；用户可在设置关闭/试听
    // 横向切屏先装导航守卫，再装具体识别器：open之后由它区分酒保消费与浏览器原生手势。
    // 管理器从左边右滑，文件抽屉从左往右推出（左滑打开、右滑收回）；不再给浏览器预留边沿26px。
    try { installHorizontalSwipeGuard(); } catch { /* 守卫装不上不影响已有手势 */ }
    installSwipeToOpenManager();   // 手机上任意酒保主界面右滑打开会话管理器，最左边界再由守卫放行浏览器
    // 镜像的另一半：从右边左滑打开文件抽屉（推拉式，主界面跟着往左走）。
    // 两条手势分属不同屏/方向，不会打架。函数内部自己挡掉电脑端，桌面端那套文件列一行都不改。
    try { installSwipeToOpenFiles(); } catch { /* 装不上就只是没有这个手势，不影响别的 */ }
    // 第三页的手势：预览页往右划翻回文件列表。单独一个安装器 —— 那一页的判据
    // （有没有预览开着、是不是停在第三页）跟"从对话流起手"完全是两套。
    try { installSwipePreview(); } catch { /* 同上 */ }
    // 页面空下来先把会话清单读进快照：这样第一次点开管理器就是"立刻有内容"，
    // 而不是先等半秒读盘（真机 82 个工作区 / 197 条会话 ≈ 0.4 秒）。
    try { primeSessionVeil(); } catch { /* 壳子建不起来就在点击那一帧现建 */ }
    if (!极简) { try { primeSessionManagerCache(); } catch { /* 预热失败不影响打开，打开时照常读 */ } }
    wireEvents();
    // 把酒保数据桥给「提示词模板」扩展（模板里能写 ofai.workspace.name 之类）。
    // 幂等、只读，装不上也不吭声（见 ejs-support.js）—— 它只是让模板多几个变量，
    // 缺了它扩展本身照常跑，不该在这里报错打扰用户。
    installEjsBridge();
    // 首次安装的两页引导（基础配置 → 联网、数据存储与许可）。「提示词模板」已先装时，
    // 联动提醒嵌在最后一页，由这一个入口统一协调，不再另起一个酒馆弹窗与引导抢层级。
    //
    // 为什么放在这里而不是像隐私模式提醒那样放到 init() 末尾：
    //   · 后面那几段 await（工作区、协作偏好、恢复进度）可能有网络往返，用户可能几十秒后才看到界面，
    //     而这件事要在他**第一次用**的时候就出现在眼前；
    //   · 它和 installEjsBridge() 是同一件事的两面（一个把数据递进去、一个把代价说出来），
    //     挨在一起读代码时不会漏掉另一半。
    // 不 await、也不接 promise：提醒是独立的展示层，失败绝不该挡住启动（同 installEjsBridge）。
    maybeShowFirstRun().catch(() => { /* 提醒失败不该影响启动 */ });
    // 提示词模板的全局 API 是异步发布的；主动观察它何时可用，而不是只在启动/开设置时
    // 各采样一次。它只负责旧的单独提醒入口；首次引导里的并入卡片由 onboarding 自己晚绑定。
    watchEjsNoticeReadiness();
    OFAI.boundChatId = currentChatKey();
    let resume = null;
    try {
        await ensureWorkspaceReady();
        bootMark('workspace-ready', heapNow() || undefined);
        // 协作偏好的正文在工作区文件里，提示词构建是同步的 ⇒ 这里先把缓存灌上。
        // 读不到不算错（会顺手写种子内容），失败也不该挡住启动。
        await refreshCollabPreference().catch(() => { /* 偏好读不到不影响启动 */ });
        bootMark('resume-card');
        resume = await applyResumeIfAny();
        bootMark('resume-done');
        restoreWatchesAfterLoad();
    } catch (e) {
        addLog('加载工作区失败', e.message);
    }
    // 上次的对话 + 滚动进度（恢复不了就按规矩拉一次）。**故意不 await**，理由见函数头。
    // 地址里点名了会话时，它是比“上次看到哪”更新的明确目标；不让旧滚动恢复把目标切回去。
    if (!(parseOfaiHash(location.hash).convId)) applyResumePosIfAny();
    if (!OFAI.sidebarOpen && OFAI.settings.lastSidebarOpen) {
        OFAI.sidebarOpen = true;
    }
    if (OFAI.sidebarOpen) {
        try {
            createSidebar();
            refreshSidebarSession();
            bootMark('sidebar');
        } catch (e) {
            OFAI.sidebarOpen = false;
            addLog('打开侧栏失败', e.message || e);
        }
    }
    renderTodoBar();
    try {
        installOfaiHashRoutes();
        if (!location.hash || location.hash === '#') syncCurrentConversationToHash();
    } catch (e) { try { addLog('地址栏状态恢复未启动', (e && e.message) || String(e)); } catch { /* */ } }
    wireAccountSyncFocus();
    // 实时镜像的接线（把 realtime.js 接进产品）。**能力门在它自己内部**：
    // 不是 Luker、或那两条通道不在时它什么都不做（官方主分支走的就是这条路）。
    // 这里不 await：探测要发请求，启动不能被它卡住。
    if (!极简) {
        import('./realtime-mirror.js')
            .then((m) => m.installRealtimeMirror())
            .catch(() => { /* 接线失败不影响扩展本身 */ });
    }
    // 刷新后的界面还原 + "接着上一条继续"。**故意不 await**：
    // 还原要等酒馆把它自己的界面搭好（这台机器上它加载很慢），在这里等会把启动卡住。
    if (resume) applyResumeUiIfAny(resume).catch((e) => addLog('刷新后的恢复流程未完成', (e && e.message) || String(e)));
    // 检测到"刷新即丢"（浏览器不给本机存储）且服务端备份也被关掉时，提醒一次。
    // 判断和弹窗都在 settings.js 里，这里只是个触发点，失败也不影响启动。
    import('../ui/settings.js')
        .then((m) => m.maybeWarnEphemeralStorage())
        .catch(() => {});
    bootMark('ready', heapNow() || undefined);
    addLog('酒保扩展已就绪' + (lowMemoryMode() ? '（低内存设备模式）' : ''));
    if (OFAI.accountSync?.detail) addLog('账号同步', OFAI.accountSync.detail);
    if (window.TavernHelper) {
        // 不提「旧脚本」：那是作者自己的迁移历史，新用户没见过，看到只会困惑。
        // 只说对任何用户都有用的那句：两边侧栏叠在一起时留一个。
        addLog('检测到酒馆助手（TavernHelper）。如果它的侧栏与酒保侧栏重叠，可只保留一个。');
    }
}

export async function activate() {
    return init();
}

/**
 * 刷新之后的收尾：把酒馆那一边的界面按快照还原，然后（如果这张卡要求）把话头接上。
 *
 * 为什么单独拿出来、而且不等它：酒馆自己的界面要几秒到几十秒才搭好（实测这台机器上
 * 它启动时要拉几十 MB 的设置），在 init() 里等会把整个扩展的启动卡死。
 *
 * **为什么要等标签页到前台**（这段是重点）：
 *   · 页面在后台时浏览器会掐掉 requestAnimationFrame、把定时器降到最快 1 秒一次，
 *     时间久了还会整页冻结、甚至把页面丢掉；
 *   · 这时候去点酒馆的面板（还原界面）会点到一半、或者点在一个还没排版的界面上；
 *   · 这时候"接着做"等于在**没人看得见的地方**开一次生成 —— 用户要的是"我回来看见它接着做"，
 *     不是"我回来发现它已经偷偷跑完了"，更不是"跑到一半被浏览器冻住"。
 * 所以这里等 `visibilitychange`：标签页一旦被切回前台，浏览器一定会发这个事件，
 * 比靠定时器硬撑可靠得多（定时器在后台本身就被节流）。
 * 等不到就不动、也**不删那张卡** —— 用户下次打开页面它还在，照样会接着做。
 */
function waitUntilVisible() {
    if (!document.hidden) return Promise.resolve(true);
    return new Promise((resolve) => {
        let done = false;
        const finish = (v) => {
            if (done) return;
            done = true;
            document.removeEventListener('visibilitychange', onVis);
            clearInterval(poll);
            resolve(v);
        };
        const onVis = () => { if (!document.hidden) finish(true); };
        document.addEventListener('visibilitychange', onVis);
        // 兜底：万一某个浏览器不发 visibilitychange（不该发生），每秒看一眼。
        // 后台定时器会被节流，所以这只是"迟早会醒"，真正的依赖是上面那个事件。
        const poll = setInterval(() => { if (!document.hidden) finish(true); }, 1000);
    });
}

async function applyResumeUiIfAny(resume) {
    if (document.hidden) {
        addLog('页面已刷新，等待标签页回到前台',
            '切回此标签页后，系统会先恢复酒馆界面，再发送交接消息以继续任务。后台标签页可能被浏览器限速或冻结，因此暂不执行这两步。');
    }
    await waitUntilVisible();

    let uiTxt = '';
    if (resume.keepUi && resume.ui) {
        try {
            const mod = await import('./ui-snapshot.js');
            const r = await mod.restoreUiSnapshot(resume.ui);
            uiTxt = mod.describeUiRestore(r);
            if (uiTxt) addLog('界面恢复', uiTxt);
            if (r.missed.length) {
                uiTxt += '　未恢复的项目：' + r.missed.join('、');
            }
        } catch (e) {
            uiTxt = '界面恢复失败，数据未受影响：' + ((e && e.message) || String(e));
            addLog('界面恢复失败，数据未受影响', (e && e.message) || String(e));
        }
    }

    const text = String(resume.continueWith || '').trim();
    let dispatched = false;
    if (text) {
        // "刷新后继续"：把接话的那句排进发送队列 —— 走的是插件本来就有的"一条一条发"队列，
        // 所以不会跟用户正在打的东西抢，也不用新造一套发送逻辑。
        try {
            const { flushQueuedSends } = await import('./generate.js');
            if (!Array.isArray(OFAI.queuedSends)) OFAI.queuedSends = [];
            OFAI.queuedSends.push({
                conversationId: OFAI.currentConversationId,
                workspaceId: OFAI.currentWorkspaceId,
                text,
                attachments: [],
                quotes: [],
                at: Date.now(),
            });
            // dispatched 只表示"排进队列了"；真正发出去没有要看 flushQueuedSends 的返回值。
            // 它有三条"没发出去但不抛错"的路径（正在生成/runActive、目标对话已不在、
            // catch 里 failToast+return false），而队列项在进函数时就已经被摘掉了 ——
            // 所以把 dispatched 提前置真，会让下面那张系统卡片说"已经接着上一条继续了。"
            // 时其实什么都没发出去，还把恢复卡删了（"下次打开再试"的兜底也没了）。
            addLog('刷新后继续：交接消息已加入发送队列', text.length > 40 ? text.slice(0, 40) + '…' : text);
            dispatched = (await flushQueuedSends()) === true;
        } catch (e) {
            addLog('刷新后继续：交接消息未发出。恢复卡已保留，下次打开此页时会重试。', (e && e.message) || String(e));
        }
    }

    pushSystemCard('界面已刷新，酒保会话已从工作区恢复。'
        + (uiTxt ? '界面恢复：' + uiTxt + '。' : '')
        + (text ? (dispatched ? '已接续刷新前的对话。' : '**交接消息未发出**。恢复卡已保留，下次打开此页时会重试。') : '')
        + '刷新前的流式生成和脚本运行不会从中断处继续。');

    // 事情都派下去了才删卡。没派出去就留着 —— 下次打开页面还会接着做。
    if (!text || dispatched) {
        try {
            const { clearResumeFlag } = await import('./persist.js');
            clearResumeFlag();
        } catch { /* 删不掉也不影响这次已经做完的事 */ }
    }
}

// 一次性维护：清掉「（本机副本 …）」冲突副本（full-push 那轮复制循环留下的）。
// 挂在启动之后、不占初始化路径；模块内部有 localStorage 标记，清完就不再跑。
function kickBranchCleanup(attempt = 0) {
    if (safeBootMode()) { console.info('[酒保] 极简启动：这次不清理冲突副本'); return; }
    try {
        // 低内存设备：等空闲、而且堆别太满再动手（这条维护一次要读几百条会话记录）
        whenIdle(() => {
            if (heapPressure()) {
                console.info('[酒保] 堆吃紧，冲突副本清理稍后再试');
                if (attempt < 20) setTimeout(() => kickBranchCleanup(attempt + 1), 15000);
                return;
            }
            import('../sync/cleanup-branches.js')
                .then((m) => m.runBranchCleanupOnce())
                .then((r) => {
                    if (r && r.deleted) console.info('[酒保] 旧冲突副本已清理 ' + r.deleted + ' 条');
                    // v1 只在启动碰一次运气：当时正在生成/堆吃紧就永远不重试。v2 限次退避重试，不阻塞聊天。
                    if (r && !r.done && /^(busy|heap|in-flight)/.test(String(r.reason || '')) && attempt < 20) {
                        setTimeout(() => kickBranchCleanup(attempt + 1), 15000);
                    }
                })
                .catch(() => { /* 维护任务失败不影响使用 */ });
        }, 6000);
    } catch { /* ignore */ }
}

// 上一次页面没走完的那一程：手机端崩溃定位就靠它。
function replayPreviousBoot() {
    try {
        const prev = bootTracePrev();
        if (!prev.length) return;
        // 只有"上一次真的没走到 ready"才说 —— 正常加载不该在日志里多一句
        if (!bootCrashStreak()) return;
        const 简介 = prev.map((x) => (x.stage || '?') + (x.lm ? '(低内存)' : '')
            + (x.t ? '@' + new Date(x.t).toLocaleTimeString() : '')).join(' → ');
        const 次 = bootCrashStreak();
        console.warn('[酒保][boot] 上一次页面停在：' + 简介 + (次 ? '（连续 ' + 次 + ' 次没走完）' : ''));
        import('../ui/log.js').then((lg) => lg.addLog('上一次页面没走完的启动阶段', 简介)).catch(() => { /* ignore */ });
        bootTracePrevClear();
    } catch { /* ignore */ }
}

if (typeof jQuery === 'function') {
    jQuery(async () => {
        try {
            await init();
        } catch (e) {
            console.error('[酒保] 初始化失败', e);
        }
        // 等初始化彻底落定再动手（这时 IDB 已经打开、设置也读好了）
        setTimeout(kickBranchCleanup, 4000);
        setTimeout(replayPreviousDbTrace, 2500);
        setTimeout(replayPreviousBoot, 1800);
    });
} else {
    init().then(() => setTimeout(kickBranchCleanup, 4000), (e) => console.error('[酒保] 初始化失败', e));
}

// 版本标记：ESM 进了页面就常驻内存，服务器换了文件也不会热更 —— 重载后在控制台
// 看到这一行才能确认跑的是哪一版（「是不是版本不对」这类问题不用再靠 trace 猜）。
try { console.info('[酒保] build ' + BUILD); } catch { /* ignore */ }
// 长任务哨兵：主线程一次占用超过 200 ms 就打一条带埋点名的警告（perf 里也能看到）。
try { installPerfLongTask(200); } catch { /* ignore */ }

// 上一次页面（很可能就是崩掉的那次）留下的大读取：刷新之后自动念出来。
// 为什么要在启动时念：塌方那一刻控制台是死的，用户点了刷新才回来 —— 而那时候页面
// 里已经没有旧进程的任何变量了。所以记录落在 localStorage，这里只负责回放。
function replayPreviousDbTrace() {
    try {
        import('../persist/core.js').then((m) => {
            const prev = m.dbTracePrevious || null;
            if (typeof prev !== 'function') return;
            const list = prev();
            const heap = (typeof m.heapSamplesPrevious === 'function') ? m.heapSamplesPrevious() : [];
            if (!list.length && !heap.length) return;
            const heapTail = heap.slice(-12).map((h) => h.mb + 'MB').join(' → ');
            const top = list.slice(-8).map((r) => r.ms + 'ms / ' + r.count + ' 条 / ~' + r.mb + 'MB\n      ' + r.stack).join('\n    ');
            const head = '上一次页面留下的大读取 ' + list.length + ' 条'
                + (heapTail ? '（堆曲线 ' + heapTail + '）' : '');
            console.warn('[酒保][db] ' + head + (top ? '\n    ' + top : ''));
            import('../ui/log.js').then((lg) => lg.addLog('上一次页面留下的大读取 ' + list.length + ' 条',
                (heapTail ? '堆曲线：' + heapTail + '\n' : '') + (top || '(没有记录)'))).catch(() => { /* ignore */ });
        }).catch(() => { /* ignore */ });
    } catch { /* ignore */ }
}

// 堆采样：每 20 秒看一眼 usedJSHeapSize。低于 1200 MB 什么都不说；
// 一旦超了就把"最近几次大读取是谁发起的"一起打出来 —— 塌方（Out of Memory）之前
// 留下的最后一条记录，往往就是元凶（trace 里只能看到 3716 MB 峰值，看不出调用者）。
try {
    let lastHeapWarn = 0;
    setInterval(() => {
        const mem = (typeof performance !== 'undefined' && performance.memory) ? performance.memory : null;
        if (!mem || !Number(mem.usedJSHeapSize)) return;
        const mb = Math.round(mem.usedJSHeapSize / 1048576);
        if (mb < 1200) return;
        if (Date.now() - lastHeapWarn < 60000) return;      // 一分钟最多一条，别把控制台刷满
        lastHeapWarn = Date.now();
        import('../persist/core.js').then((m) => {
            try { m.heapSamplePersist(mb); } catch { /* ignore */ }
            const top = (m.dbTrace || []).slice(-5).map((r) => r.ms + 'ms/' + r.count + '条/~' + r.mb + 'MB ' + r.stack).join('\n    ');
            console.warn('[酒保][heap] 堆 ' + mb + ' MB（上限 ' + Math.round(mem.jsHeapSizeLimit / 1048576) + ' MB）'
                + (top ? '\n  最近的大读取：\n    ' + top : '\n  （还没有记录到大读取）'));
        }).catch(() => { /* ignore */ });
    }, 20000);
} catch { /* ignore */ }

window.OutfieldAI = {
    build: BUILD,
    init,
    onChatChanged,
    scheduleSessionSave,
    OFAI,
    ofaiSaveLocal,
    // 「关于」页：会连哪些地址、会不会收数据、版权与许可都在里面（社区要求放醒目位置）。
    // 动态引入：这页没人点就不该出现在启动的静态依赖图里。
    about: () => import('../ui/about.js').then((m) => m.openAbout()),
    // 性能排障：控制台执行 OutfieldAI.perf() 看统计，OutfieldAI.perfReset() 清零
    perf: perfPrint,
    // 大读取黑匣子：OutfieldAI.dbTrace() 看最近"读了多大一坨、谁读的"（2026-12-06 那次 3716 MB 塌方靠它定位）
    dbTrace: () => import('../persist/core.js').then((m) => m.dbTrace.slice()),
    // 上一次页面（崩掉的那次）留下的记录 —— 已经落盘，刷新之后还在
    dbTracePrev: () => import('../persist/core.js').then((m) => m.dbTracePrevious()),
    dbTracePrevClear: () => import('../persist/core.js').then((m) => m.dbTracePrevClear()),
    heapPrev: () => import('../persist/core.js').then((m) => m.heapSamplesPrevious()),
    // 低内存设备模式：手机上默认自动打开；OutfieldAI.lowMemory(true/false/'auto') 可强制
    lowMemory: (v) => setLowMemoryMode(v),
    heap: () => heapNow(),
    bootPrev: () => bootTracePrev(),
    bootPrevClear: () => bootTracePrevClear(),
    perfSnapshot,
    perfReset,
    // 通路排障：控制台执行 OutfieldAI.channels() 看每个功能当前走哪条路、
    // 后端认成哪个分支、后端接口表是按哪个版本算的。换过酒馆分支/升过级之后可以用
    // OutfieldAI.channelsSync() 强制重算一遍。
    channels: channelStatus,
    channelsSync: syncChannels,
    channelRoute: routeFor,
    // 请求检查器（Luker 分支专有）。控制台里 OutfieldAI.inspector.get('latest') 就是单条请求全文，
    // 和 library_read inspector/<id> 读到的是同一份文本；open() 打开侧栏那个面板。
    // 官方分支上 available() 返回 available:false 并说明原因，get/text 会直接抛错。
    inspector: {
        available: () => import('./inspector.js').then((m) => m.probeInspector()),
        list: (opts) => import('./inspector.js').then((m) => m.fetchInspectorItems(opts || {})),
        get: (id) => import('./inspector.js').then((m) => m.fetchInspectorDetail(id)),
        text: (id) => import('./inspector.js').then((m) => m.inspectorGetText(id)),
        listText: (opts) => import('./inspector.js').then((m) => m.inspectorListText(opts || {})),
        open: () => import('../ui/inspector-panel.js').then((m) => m.openInspectorPanel()),
    },
};
