/**
 * 首次安装引导（两页）：
 *   1. 默认配置：API 预设 / 上下文窗口 / 子 Agent 预设 / 服务器漫游 / DeepSeek 搜索密钥。
 *   2. 联网、数据存储与许可（直接复用「关于」的完整说明页）；若先装了提示词模板，
 *      联动提醒嵌在这一页顶部，不再额外弹一个与引导抢焦点的窗口。
 *
 * 只给真正的新安装看：老用户存档没有 onboardingShownRev，loadSettings 会迁移为已完成。
 * 强制阅读 = 不响应 Esc / 点遮罩；只有右上角「下一页」进入最后一页，再由「不再显示」完成并落盘。
 */
import { OFAI, ONBOARDING_REV, getCtx, toast } from '../src/state.js';
import {
    listMainApiPresetOptions, listWorkerCompletionPresetOptions,
    normalizeMainApiPreset, normalizeWorkerLlmPreset,
} from '../src/env.js';
import { iconSvg } from './icons.js';
import { isMobileLayout, syncModalToVisualViewport } from './dom.js';
import {
    EJS_NOTICE_REV, EJS_NOTICE_TITLE, EJS_NOTICE_DETAIL,
    ejsAvailable, ejsNoticeShownRev, markEjsNoticeShown, maybeShowEjsNotice,
} from '../src/ejs-support.js';
import { openAbout, attachOnboardingEjsNotice } from './about.js';

const MODAL_ID = 'ofai-onboard-modal';
let active = false;

function settingsReady() {
    return !!(OFAI.settings && !OFAI.settingsPending);
}

export function onboardingNeeded() {
    if (globalThis.__ofaiNoOnboarding === true) return false;
    if (!settingsReady()) return false;
    const rev = Number(OFAI.settings.onboardingShownRev);
    return !Number.isFinite(rev) || rev < ONBOARDING_REV;
}

function shouldEmbedEjsNotice() {
    if (globalThis.__ofaiNoEjsNotice === true) return false;
    return ejsAvailable() && ejsNoticeShownRev() < EJS_NOTICE_REV;
}

function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
}

function fillSelect(sel, options, current, firstLabel) {
    const seen = new Set();
    options.forEach((opt, i) => {
        const value = opt && opt.value != null ? String(opt.value) : '';
        if (seen.has(value)) return;
        seen.add(value);
        const o = el('option', '', i === 0 ? firstLabel : (opt.label || value || '（默认）'));
        o.value = value;
        sel.appendChild(o);
    });
    const cur = current == null ? '' : String(current);
    if (cur && !seen.has(cur)) {
        const o = el('option', '', cur);
        o.value = cur;
        sel.appendChild(o);
    }
    sel.value = seen.has(cur) || cur ? cur : '';
    if (sel.selectedIndex < 0) sel.value = '';
}

function makeItem(o) {
    const root = el('div', 'ofai-ab-card ofai-ob-item' + (o.wide ? ' is-wide ' : ' ') + (o.tone || ''));
    const ico = el('span', 'ofai-ab-card-ico');
    ico.innerHTML = iconSvg(o.icon, 17);
    const body = el('div', 'ofai-ab-card-body ofai-ob-item-body');
    const row = el('div', 'ofai-ob-item-row');
    const copy = el('div', 'ofai-ob-item-copy');
    const head = el('div', 'ofai-ob-item-head');
    head.appendChild(el('div', 'ofai-ab-card-title', o.title));
    if (o.badge) head.appendChild(el('span', 'ofai-ab-badge', o.badge));
    const hint = el('div', 'ofai-ab-desc ofai-ob-item-hint', o.desc || '');
    copy.append(head, hint);
    const host = el('div', 'ofai-ob-control');
    row.append(copy, host);
    body.appendChild(row);
    root.append(ico, body);
    return { root, host, hint };
}

function flushSettings(persist) {
    try {
        persist.saveSettings();
        const ctx = getCtx();
        if (ctx && typeof ctx.saveSettings === 'function') {
            try { return Promise.resolve(ctx.saveSettings()).catch(() => {}); } catch { return Promise.resolve(); }
        }
    } catch { /* 引导仍可继续；下次正常设置保存会带上内存值 */ }
    return Promise.resolve();
}

async function completeDraft(d) {
    const s = OFAI.settings;
    const persist = await import('../src/persist.js');
    const ctxMap = { ...(s.maxContextByPreset && typeof s.maxContextByPreset === 'object' ? s.maxContextByPreset : {}) };
    // 只保留用户在这次引导里实际改过/选中接口的值；其它接口的旧值与普通设置页完全一致。
    const n = Math.floor(Number(d.ctxInput.value));
    if (Number.isFinite(n) && n > 0) ctxMap[d.currentMain] = Math.max(1, Math.min(10000000, n));
    else delete ctxMap[d.currentMain];
    s.mainApiPreset = normalizeMainApiPreset(d.currentMain);
    s.workerLlmPreset = normalizeWorkerLlmPreset(d.currentWorker);
    s.maxContextByPreset = ctxMap;
    if (!(Number(s.maxContextTokens) > 0)) s.maxContextTokens = 1000000;
    s.dsApiKey = String(d.keyInput.value || '').trim();
    // 先把配置写进设置袋；完成标记等所有选择（尤其漫游切换）确实生效后才写。
    persist.saveSettings();

    let warning = '';
    try {
        const A = await import('../src/account-sync.js');
        const actual = A.accountSyncEnabled();
        if (actual !== d.syncWanted) {
            if (d.syncWanted === false) {
                // 首次安装、还没给这台设备看过任何漫游内容：用户在这里选“只存本机”，
                // 立即按设备记住关闭即可，不必先下载/核对一份服务器离线副本再关（手机上新装会白等很久）。
                // 这不是设置页里对既有资料的关闭：那边仍走 setAccountSyncEnabled 的完整快照闸门。
                const B = await import('../sync/base.js');
                if (!B.writeDeviceSyncEnabled(false) || A.accountSyncEnabled()) {
                    throw new Error('本机开关保存失败，服务器漫游仍保持原状');
                }
            } else {
            const r = await A.setAccountSyncEnabled(d.syncWanted);
            const applied = !!(r && (r.enabled === undefined ? r.ok !== false : r.enabled === d.syncWanted));
            if (!applied || (d.syncWanted === false && r.ok === false)) {
                const msg = (r && r.error) || (d.syncWanted ? '未能开启服务器漫游' : '未能关闭服务器漫游');
                try { toast('warning', msg + '。可以再点一次「不再显示」重试，或保持当前漫游状态先完成引导。'); } catch { /* ignore */ }
                return { ok: false, error: msg };
            }
            if (r.ok === false) warning = r.error || '服务器漫游已切换，但首次同步尚未完成，稍后会自动重试。';
            }
        }
    } catch (e) {
        const msg = String((e && e.message) || e);
        try { toast('warning', '服务器漫游没有切换成功：' + msg); } catch { /* ignore */ }
        return { ok: false, error: msg };
    }

    // 只在提醒卡片确实已进入最后一页 DOM 时才算“已经展示”。入口时的布尔快照不算证据：
    // 第三方可能稍后才挂上 API，before 不补插、after 却误记已读，会永久吞掉这版提醒。
    let ejsShown = false;
    try { ejsShown = !!(d.noticeState && typeof d.noticeState.ensure === 'function' && d.noticeState.ensure()); } catch { ejsShown = false; }
    s.onboardingShownRev = ONBOARDING_REV;
    if (ejsShown) markEjsNoticeShown();
    await flushSettings(persist);
    if (d.noticeState) d.noticeState.finished = true;
    if (warning) { try { toast('warning', warning); } catch { /* ignore */ } }
    return { ok: true };
}

function openOnboardingPage(actualSyncEnabled) {
    // 提醒不再在打开第1页时冻结成布尔值：点击“下一页”和最后一页停留期间都允许晚到。
    // shown 只由真实插图成功置位；finished 只在成功完成引导后置位供 onDone 善后。
    const noticeState = { shown: false, finished: false, ensure: null };
    let ejsRetryTimer = 0;
    const stopEjsRetry = () => {
        if (ejsRetryTimer) { clearTimeout(ejsRetryTimer); ejsRetryTimer = 0; }
    };
    const ensureNotice = () => {
        if (noticeState.shown) return true;
        if (!shouldEmbedEjsNotice()) return false;
        if (!attachOnboardingEjsNotice({ title: EJS_NOTICE_TITLE, detail: EJS_NOTICE_DETAIL })) return false;
        noticeState.shown = true;
        return true;
    };
    noticeState.ensure = ensureNotice;
    const watchNotice = () => {
        stopEjsRetry();
        if (!active || noticeState.shown || noticeState.finished) return;
        if (globalThis.__ofaiNoEjsNotice === true || ejsNoticeShownRev() >= EJS_NOTICE_REV) return;
        // 还在第1页就没有“最后一页”可插；Next 会现查一次，不必在第1页空转。
        if (!document.querySelector('#ofai-about-modal.ofai-onboarding-about')) return;
        if (ensureNotice()) return;
        ejsRetryTimer = setTimeout(watchNotice, 100);
    };
    let currentMain = normalizeMainApiPreset(OFAI.settings.mainApiPreset);
    let currentWorker = normalizeWorkerLlmPreset(OFAI.settings.workerLlmPreset);
    let syncWanted = typeof actualSyncEnabled === 'boolean' ? actualSyncEnabled : OFAI.settings.accountSyncEnabled !== false;
    const ctxMap = { ...(OFAI.settings.maxContextByPreset && typeof OFAI.settings.maxContextByPreset === 'object' ? OFAI.settings.maxContextByPreset : {}) };
    const fallbackCtx = Number(OFAI.settings.maxContextTokens) > 0 ? Number(OFAI.settings.maxContextTokens) : 1000000;
    const effectiveCtx = (key) => {
        const n = Number(ctxMap[key]);
        return Number.isFinite(n) && n > 0 ? n : fallbackCtx;
    };

    const modal = el('div', 'ofai-sm-modal ofai-onboard-modal' + (isMobileLayout() ? ' ofai-sm-mobile' : ''));
    modal.id = MODAL_ID;
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'ofai-ob-title');
    modal.setAttribute('aria-describedby', 'ofai-ob-intro-desc');
    const panel = el('div', 'ofai-onboard-panel');
    const head = el('div', 'ofai-sm-head ofai-ob-head');
    const title = el('div', 'ofai-sm-title');
    title.innerHTML = '<span class="ofai-sm-title-main" id="ofai-ob-title">酒保 <span class="ofai-ob-kicker">新手引导</span></span>'
        + '<span class="ofai-sm-title-sub">第 1 页 / 共 2 页 · 先选好默认配置</span>';
    const nextBtn = el('button', 'ofai-sm-close ofai-ob-next');
    nextBtn.type = 'button';
    nextBtn.innerHTML = '<span>下一页</span>' + iconSvg('chevron-right', 14);
    head.append(title, nextBtn);
    const body = el('div', 'ofai-about-body ofai-ob-body');
    const intro = el('div', 'ofai-ob-intro');
    const introIco = el('span', 'ofai-ob-intro-ico');
    introIco.innerHTML = iconSvg('sliders-horizontal', 19);
    const introCopy = el('div', 'ofai-ob-intro-copy');
    introCopy.append(el('div', 'ofai-ob-intro-title', '先选好默认配置'), el('div', 'ofai-ob-intro-desc', '只需半分钟。以后想改，都可以在「设置」里找到这些选项。'));
    introCopy.querySelector('.ofai-ob-intro-desc').id = 'ofai-ob-intro-desc';
    intro.append(introIco, introCopy);
    const grid = el('div', 'ofai-ab-grid ofai-ob-grid');

    const selectCls = 'ofai-setting-input ofai-setting-select ofai-ob-select';
    const a = makeItem({
        icon: 'zap', tone: 'is-green', title: '默认 API 预设',
        desc: '建议切换为使用DeepSeek的api预设',
    });
    const mainSel = el('select', selectCls);
    fillSelect(mainSel, listMainApiPresetOptions(), currentMain, '使用主聊天api预设');
    mainSel.id = 'ofai-ob-main-preset';
    a.host.appendChild(mainSel);

    const c = makeItem({
        icon: 'layers', tone: 'is-green', title: '上下文窗口',
        desc: '单位为 tokens，默认 1M（1,000,000）。',
    });
    const ctxWrap = el('div', 'ofai-ob-ctx');
    const ctxInput = el('input', 'ofai-setting-input ofai-ob-ctx-input');
    ctxInput.id = 'ofai-ob-context-window';
    ctxInput.type = 'number';
    ctxInput.inputMode = 'numeric';
    ctxInput.min = '1';
    ctxInput.max = '10000000';
    ctxInput.step = '1000';
    ctxInput.value = String(effectiveCtx(currentMain));
    ctxInput.setAttribute('aria-label', '上下文窗口 tokens');
    ctxWrap.append(ctxInput, el('span', 'ofai-ob-unit', 'tokens'));
    c.host.appendChild(ctxWrap);

    const w = makeItem({
        icon: 'send', tone: 'is-green', title: '子 Agent 预设',
        desc: '建议使用空对话补全预设',
    });
    const workerSel = el('select', selectCls);
    fillSelect(workerSel, listWorkerCompletionPresetOptions(), currentWorker, '使用当前预设');
    workerSel.id = 'ofai-ob-worker-preset';
    w.host.appendChild(workerSel);

    const r = makeItem({
        icon: 'refresh-cw', tone: syncWanted ? 'is-green' : 'is-muted', title: '服务器漫游',
        desc: syncWanted ? '已开启：内容存到酒馆账号，换设备登录也能恢复。' : '已关闭：内容只保存在本机，不再上传或下载。',
    });
    const syncTog = el('button', 'ofai-setting-toggle ofai-ob-roam' + (syncWanted ? ' active' : ''));
    syncTog.type = 'button';
    syncTog.setAttribute('role', 'switch');
    syncTog.setAttribute('aria-checked', syncWanted ? 'true' : 'false');
    syncTog.setAttribute('aria-label', '服务器漫游');
    syncTog.onclick = () => {
        syncWanted = !syncWanted;
        syncTog.classList.toggle('active', syncWanted);
        syncTog.setAttribute('aria-checked', syncWanted ? 'true' : 'false');
        r.root.classList.toggle('is-green', syncWanted);
        r.root.classList.toggle('is-muted', !syncWanted);
        r.hint.textContent = syncWanted ? '已开启：内容存到酒馆账号，换设备登录也能恢复。' : '已关闭：内容只保存在本机，不再上传或下载。';
    };
    r.host.appendChild(syncTog);

    const k = makeItem({
        icon: 'search', tone: 'is-amber', title: 'DeepSeek 搜索密钥', badge: '可不填',
        desc: '填入DeepSeek api秘钥即可', wide: true,
    });
    const keyInput = el('input', 'ofai-setting-input ofai-ob-key');
    keyInput.id = 'ofai-ob-deepseek-key';
    keyInput.type = 'password';
    keyInput.autocomplete = 'off';
    keyInput.spellcheck = false;
    keyInput.placeholder = 'sk-…（可不填）';
    keyInput.value = OFAI.settings.dsApiKey || '';
    keyInput.setAttribute('aria-label', 'DeepSeek 搜索密钥（可不填）');
    k.host.appendChild(keyInput);

    mainSel.onchange = () => {
        currentMain = mainSel.value || '';
        ctxInput.value = String(effectiveCtx(currentMain));
    };
    ctxInput.oninput = () => {
        const n = Math.floor(Number(ctxInput.value));
        if (Number.isFinite(n) && n > 0) ctxMap[currentMain] = Math.max(1, Math.min(10000000, n));
        else delete ctxMap[currentMain];
    };
    ctxInput.onblur = () => { if (!(Number(ctxInput.value) > 0)) ctxInput.value = String(effectiveCtx(currentMain)); };
    workerSel.onchange = () => { currentWorker = workerSel.value || ''; };

    grid.append(a.root, c.root, w.root, r.root, k.root);
    const foot = el('div', 'ofai-ob-foot');
    const footIco = el('span', 'ofai-ob-foot-ico');
    footIco.innerHTML = iconSvg('shield', 14);
    foot.append(footIco, el('span', '', '下一页带你了解：酒保会连接哪里、保存什么，以及使用许可。'));
    body.append(intro, grid, foot);
    panel.append(head, body);
    modal.appendChild(panel);
    document.body.appendChild(modal);
    requestAnimationFrame(() => modal.classList.add('on'));
    syncModalToVisualViewport(modal);
    try { nextBtn.focus(); } catch { /* ignore */ }

    nextBtn.onclick = () => {
        if (!document.getElementById(MODAL_ID)) return;
        const draft = { currentMain, currentWorker, syncWanted, ctxMap, ctxInput, keyInput, noticeState };
        // 先摘第一页，再进同一套设计语言的最后一页；两页不会同时存在。
        modal.classList.remove('on');
        modal.remove();
        const ejsReadyForLastPage = shouldEmbedEjsNotice();
        openAbout({
            mode: 'onboarding',
            ejsNotice: ejsReadyForLastPage ? { title: EJS_NOTICE_TITLE, detail: EJS_NOTICE_DETAIL } : null,
            onComplete: () => completeDraft(draft),
            onDone: () => {
                active = false;
                stopEjsRetry();
                // 从未并入（包括 API 在最后一刻仍未就绪）就不能静默跳过：引导关了之后
                // 立即可用就弹原的一次性提醒；还不可用则 init 的 readiness 探针会继续等。
                if (noticeState.finished && !noticeState.shown) {
                    try { maybeShowEjsNotice().catch(() => { /* 提醒失败不影响已完成引导 */ }); } catch { /* ignore */ }
                }
            },
        });
        // openAbout 同步建 DOM：已经插上就记 shown；没插上（或还没就绪）由100ms晚绑定续看。
        if (document.getElementById('ofai-ob-ejs-notice')) noticeState.shown = true;
        if (!noticeState.shown) watchNotice();
    };
}

/**
 * 启动入口：设置真正就绪后才判断；新安装打开两页引导，否则维持原有的「提示词模板」单独提醒。
 * 重复调用幂等（init 与设置到达兜底回调都会调）。
 */
export async function maybeShowFirstRun() {
    if (active || document.getElementById(MODAL_ID) || document.querySelector('#ofai-about-modal.ofai-onboarding-about')) return true;
    if (!settingsReady()) {
        // 酒馆设置还没读进来时，既不能判断是不是新安装，也不能先弹 EJS 提醒：
        // 新用户很可能正是「先装提示词模板、后装酒保」；必须等确认回调统一分流，避免两个提醒抢层级。
        globalThis.__ofaiFirstRunDeferred = true;
        return false;
    }
    globalThis.__ofaiFirstRunDeferred = false;
    if (onboardingNeeded()) {
        active = true;
        try {
            const A = await import('../src/account-sync.js');
            let actualSync = OFAI.settings.accountSyncEnabled !== false;
            try { actualSync = A.accountSyncEnabled(); } catch { /* 取不到时走默认 */ }
            openOnboardingPage(actualSync);
            return true;
        } catch (e) {
            active = false;
            console.warn('[酒保] 首次引导未能打开', e);
            try { return await maybeShowEjsNotice(); } catch { return false; }
        }
    }
    try { return await maybeShowEjsNotice(); } catch { return false; }
}
