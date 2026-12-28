/**
 * 「关于」页：用四张状态卡 + 四个图标标签页，把联网、存储、第三方和许可讲清楚。
 * 说明留短句，详细条件放卡片里；不把整页做成文字墙，也不省略风险披露。
 */
import { syncModalToVisualViewport, isMobileLayout } from './dom.js';
import { iconSvg } from './icons.js';
import { isOfaiRouterStarted, isOfaiRouteApplying, pushOfaiOverlay, replaceOfaiOverlay, dismissOfaiOverlay } from './hash-router.js';

const MODAL_ID = 'ofai-about-modal';

/** 顶部一眼看懂的四个事实。 */
const STATUS = [
    { icon: 'shield', tone: 'is-green', k: '作者服务器', v: '没有', s: '不统计 · 不遥测 · 不上报崩溃' },
    { icon: 'send', tone: 'is-green', k: '模型请求', v: '只走你的服务', s: '由你在酒馆里配置' },
    { icon: 'sliders-horizontal', tone: 'is-amber', k: '默认开启', v: '2 项 · 都能关', s: '服务器漫游 / 酒馆代抓' },
    { icon: 'book-open', tone: 'is-green', k: '许可', v: 'AGPL-3.0 自由软件', s: '可商用 · 修改版联网须开源' },
];

function statusCard(s) {
    return '<div class="ofai-ab-status ' + s.tone + '">'
        + '<span class="ofai-ab-status-ico">' + iconSvg(s.icon, 16) + '</span>'
        + '<div class="ofai-ab-status-copy"><div class="ofai-ab-status-k">' + s.k + '</div>'
        + '<div class="ofai-ab-status-v">' + s.v + '</div><div class="ofai-ab-status-s">' + s.s + '</div></div></div>';
}

function card(o) {
    const badge = o.badge ? '<span class="ofai-ab-badge ' + (o.tone || '') + '">' + o.badge + '</span>' : '';
    return '<div class="ofai-ab-card ' + (o.wide ? 'is-wide ' : '') + (o.tone || '') + '">'
        + '<span class="ofai-ab-card-ico">' + iconSvg(o.icon, 16) + '</span>'
        + '<div class="ofai-ab-card-body"><div class="ofai-ab-card-head"><span class="ofai-ab-card-title">' + o.title + '</span>' + badge + '</div>'
        + (o.host ? '<div class="ofai-ab-host">' + o.host + '</div>' : '')
        + '<div class="ofai-ab-desc">' + o.desc + '</div>'
        + (o.path ? '<div class="ofai-ab-path">' + iconSvg('settings', 11) + '<span>' + o.path + '</span></div>' : '')
        + '</div></div>';
}

function note(icon, html, tone) {
    return '<div class="ofai-ab-note ' + (tone || '') + '">' + '<span class="ofai-ab-note-ico">' + iconSvg(icon, 14) + '</span><span>' + html + '</span></div>';
}

const NET_PANEL = '<div class="ofai-ab-callout">'
    + '<span class="ofai-ab-callout-ico">' + iconSvg('alert-triangle', 17) + '</span>'
    + '<div><div class="ofai-ab-callout-title">脚本与酒馆页面同权</div>'
    + '<div class="ofai-ab-callout-text">脚本胶囊、页面脚本、已启用的 EJS 联动可读取页面内存和你的密钥，只用在可信内容上。</div></div></div>'
    + '<div class="ofai-ab-grid">'
    + card({ icon: 'zap', title: 'DeepSeek', badge: '填密钥 + 用功能时', host: 'api.deepseek.com', desc: '用你的密钥请求搜索、读网页、OCR、语音转文字。' })
    + card({ icon: 'send', title: '推荐子 Agent', badge: '仅点测试连接时', host: 'api.openai.com · api.deepseek.com/beta · openrouter.ai · api.mistral.ai · api.groq.com · api.x.ai · api.cohere.ai', desc: '这些只是默认选项，不会自动连接；填哪个测哪个。' })
    + card({ icon: 'globe', title: '自定义抓取 / 搜索线路', badge: '用你填的线路', tone: 'is-amber', wide: true, desc: '用网页或搜索时向你的线路取内容。Python 的 pyfetch、bash 的 curl、页面脚本和 Markdown 远程图片可访问任意地址。' })
    + '</div>';

const DATA_PANEL = '<div class="ofai-ab-list">'
    + card({ icon: 'refresh-cw', title: '服务器漫游', badge: '默认开启', desc: '把工作区和会话存到当前酒馆账号的 user/files，换设备可恢复。', path: '设置 → 存储与备份 →「服务器漫游」' })
    + card({ icon: 'globe', title: '经酒馆服务器抓取网页', badge: '默认开启', desc: '部分网站浏览器不能直连，改由酒馆服务器代抓。', path: '设置 → 联网与工具 →「经酒馆服务器抓取与搜索」' })
    + '</div><div class="ofai-ab-sub">数据存在哪</div><div class="ofai-ab-grid">'
    + card({ icon: 'image', title: '当前浏览器', badge: '工作区文件', desc: '正文、图片、附件存在这里；开了服务器漫游也会复制到酒馆账号的 user/files。' })
    + card({ icon: 'database', title: '你的酒馆账号', badge: '设置与会话', tone: 'is-amber', desc: '工作区设置、会话、插件设置和 DeepSeek 密钥。用别人的云酒馆时对方服务器能看到，只填愿意让他看到的密钥。' })
    + '</div>';

const VENDOR_PANEL = '<div class="ofai-ab-grid">'
    + card({ icon: 'pencil', title: 'rough-notation', badge: 'MIT', desc: '正文手绘下划线。' })
    + card({ icon: 'image', title: 'Lucide 图标', badge: 'ISC', desc: '界面用的 SVG 图标。' })
    + card({ icon: 'code', title: 'Pyodide + CPython', badge: 'MPL-2.0 / PSF', desc: '浏览器里的 Python 3.14.2；运行文件随包。' })
    + card({ icon: 'code', title: 'bashkit', badge: 'MIT', desc: '浏览器里的 bash；运行文件随包。' })
    + card({ icon: 'code', title: 'v86 + BIOS', badge: 'BSD-2', desc: '浏览器内的 x86 虚拟机。' })
    + card({ icon: 'file-archive', title: 'Buildroot Linux 示例镜像', badge: 'GPL-2.0 等', tone: 'is-amber', desc: 'bin/buildroot-bzimage68.bin，随包镜像；属于第三方组件，按其原许可分发。' })
    + '</div>' + note('info', '许可原文与来源见发行包 <b>THIRD_PARTY_NOTICES.md</b>。Pyodide、bashkit 的运行文件随包，不在使用时联网下载。Linux 镜像的构建配方、配置补丁与对应第三方源码清单见 <a href="https://github.com/WhantCanISay/jiubao-ai/tree/linux-source-1.0" target="_blank" rel="noopener noreferrer">Linux 镜像对应源码</a>。');

function perm(kind, icon, title, strong, small) {
    return '<div class="ofai-ab-perm ' + kind + '"><div class="ofai-ab-perm-head">' + iconSvg(icon, 15) + '<span>' + title + '</span></div>'
        + '<div class="ofai-ab-perm-strong">' + strong + '</div><div class="ofai-ab-perm-small">' + small + '</div></div>';
}

const LICENSE_PANEL = '<div class="ofai-ab-license">'
    + '<div class="ofai-ab-lic-head"><span class="ofai-ab-lic-ico">' + iconSvg('book-open', 19) + '</span>'
    + '<div><div class="ofai-ab-lic-title">AGPL-3.0-only</div><div class="ofai-ab-lic-sub">GNU Affero 通用公共许可证第 3 版 · 官方英文原文随包</div></div></div>'
    + '<div class="ofai-ab-perms">'
    + perm('is-ok', 'check', '可以', '使用 · 修改 · 分发', '个人、商业、收费均可；可自由研究和改进')
    + perm('is-req', 'shield', '网络服务也要开放源码', '用户通过网络使用修改版时', '须向这些用户提供获取对应源码的方式')
    + perm('is-req', 'shield', '沿用同一许可', '修改版不得改回闭源', '分发修改版须附许可原文并保留版权、修改声明')
    + '</div></div>'
    + note('info', '本项目主许可为 GNU AGPL v3.0，SPDX：<b>AGPL-3.0-only</b>。第三方组件适用各自许可，详见 <b>THIRD_PARTY_NOTICES.md</b>；本软件按现状提供，不担保。完整条款见发行包 <b>LICENSE</b>。');

const TABS = [
    { id: 'net', label: '联网', icon: 'globe', html: NET_PANEL },
    { id: 'data', label: '数据', icon: 'database', html: DATA_PANEL },
    { id: 'vendor', label: '第三方', icon: 'layers', html: VENDOR_PANEL },
    { id: 'license', label: '许可', icon: 'book-open', html: LICENSE_PANEL },
];

let primed = null;
let manifestPromise = null;
let aboutRouteSelect = null;
let aboutRouteClose = null;

export function primeAbout() {
    if (primed) return;
    try { primed = buildModal(); } catch { primed = null; }
}

export function openAbout(opts = {}) {
    const guide = opts && opts.mode === 'onboarding';
    if (!guide && opts.fromRoute !== true && isOfaiRouterStarted() && !isOfaiRouteApplying()) {
        pushOfaiOverlay('about', opts.tab || 'net', { claim: true });
    }
    const existing = document.getElementById(MODAL_ID);
    if (existing) {
        existing.classList.add('on');
        if (!guide && opts.tab && aboutRouteSelect) aboutRouteSelect(opts.tab, opts.fromRoute === true || isOfaiRouteApplying());
        return;
    }
    const rec = guide ? buildModal(opts) : (primed || (primed = buildModal()));
    rec.modal.classList.toggle('ofai-onboarding-about', guide);
    rec.modal.classList.toggle('ofai-sm-mobile', isMobileLayout());
    document.body.appendChild(rec.modal);
    rec.modal.classList.add('on');
    syncModalToVisualViewport(rec.modal);
    document.addEventListener('keydown', rec.onKey, true);
    try { rec.closeBtn.focus(); } catch { /* ignore */ }
    rec.fill();
    if (!guide && opts.tab && aboutRouteSelect) aboutRouteSelect(opts.tab, opts.fromRoute === true || isOfaiRouteApplying());
}

export function closeAbout(opts = {}) {
    const modal = document.getElementById(MODAL_ID);
    if (!modal) return;
    if (opts.fromRoute !== true && isOfaiRouterStarted() && !isOfaiRouteApplying() && dismissOfaiOverlay('about')) return;
    if (aboutRouteClose) aboutRouteClose(opts);
    else { modal.classList.remove('on'); modal.remove(); }
}

function buildModal(opts = {}) {
    const guide = opts && opts.mode === 'onboarding';
    const modal = document.createElement('div');
    modal.className = 'ofai-sm-modal';
    modal.id = MODAL_ID;
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', guide ? '酒保新手指引：联网、数据存储与许可' : '关于酒保');

    const panel = document.createElement('div');
    panel.className = 'ofai-about-panel';
    const head = document.createElement('div');
    head.className = 'ofai-sm-head';
    const title = document.createElement('div');
    title.className = 'ofai-sm-title';
    title.innerHTML = '<span class="ofai-sm-title-main">酒保 <span class="ofai-about-ver"></span></span>'
        + '<span class="ofai-sm-title-sub">' + (guide ? '第 2 页 / 共 2 页 · ' : '') + '联网、数据存储与许可</span>';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'ofai-sm-close';
    closeBtn.textContent = guide ? '不再显示' : '关闭';
    if (guide) closeBtn.classList.add('ofai-ob-final');
    head.append(title, closeBtn);

    const body = document.createElement('div');
    body.className = 'ofai-about-body';
    body.innerHTML = '<div class="ofai-ab-status-grid">' + STATUS.map(statusCard).join('') + '</div>'
        + '<div class="ofai-ab-tabs" role="tablist" aria-label="关于酒保的分区">'
        + TABS.map((t, i) => '<button type="button" class="ofai-ab-tab' + (i === 0 ? ' on' : '') + '" role="tab" id="ofai-ab-tab-' + t.id + '" aria-controls="ofai-ab-panel-' + t.id + '" aria-selected="' + (i === 0 ? 'true' : 'false') + '" tabindex="' + (i === 0 ? '0' : '-1') + '">' + iconSvg(t.icon, 15) + '<span>' + t.label + '</span></button>').join('')
        + '</div>'
        + TABS.map((t, i) => '<div class="ofai-ab-panel" role="tabpanel" id="ofai-ab-panel-' + t.id + '" aria-labelledby="ofai-ab-tab-' + t.id + '"' + (i === 0 ? '' : ' hidden') + '>' + t.html + '</div>').join('');
    if (guide && opts.ejsNotice) body.insertBefore(buildOnboardingEjsNotice(opts.ejsNotice), body.querySelector('.ofai-ab-tabs'));
    const foot = document.createElement('div');
    foot.className = 'ofai-ab-foot';
    foot.innerHTML = '<span class="ofai-ab-foot-note">页面说明可对照源码核实</span><span class="ofai-about-line" style="display:none">源码仓库：<span class="ofai-about-home"></span></span>';
    body.appendChild(foot);

    const tabs = Array.from(body.querySelectorAll('.ofai-ab-tab'));
    const panels = Array.from(body.querySelectorAll('.ofai-ab-panel'));
    const select = (idx, routeOpts = {}) => {
        tabs.forEach((b, j) => { b.classList.toggle('on', j === idx); b.setAttribute('aria-selected', j === idx ? 'true' : 'false'); b.tabIndex = j === idx ? 0 : -1; });
        panels.forEach((p, j) => { p.hidden = j !== idx; });
        if (!guide && routeOpts.fromRoute !== true && isOfaiRouterStarted() && !isOfaiRouteApplying()) {
            replaceOfaiOverlay('about', TABS[idx].id);
        }
    };
    if (!guide) aboutRouteSelect = (tab, fromRoute = false) => {
        const idx = TABS.findIndex((t) => t.id === tab);
        if (idx >= 0) select(idx, { fromRoute });
        return idx >= 0;
    };
    tabs.forEach((b, idx) => {
        b.addEventListener('click', () => select(idx));
        b.addEventListener('keydown', (e) => {
            let n = -1;
            if (e.key === 'ArrowRight') n = (idx + 1) % tabs.length;
            else if (e.key === 'ArrowLeft') n = (idx - 1 + tabs.length) % tabs.length;
            else if (e.key === 'Home') n = 0;
            else if (e.key === 'End') n = tabs.length - 1;
            if (n < 0) return;
            e.preventDefault(); select(n); tabs[n].focus();
        });
    });

    panel.append(head, body);
    modal.appendChild(panel);

    const close = (closeOpts = {}) => {
        if (!guide && closeOpts.route !== true && isOfaiRouterStarted() && !isOfaiRouteApplying() && dismissOfaiOverlay('about')) return;
        if (aboutRouteClose === close) { aboutRouteClose = null; aboutRouteSelect = null; }
        document.removeEventListener('keydown', onKey, true);
        modal.classList.remove('on');
        modal.remove();
        const ta = document.getElementById('send_textarea');
        if (ta && !isMobileLayout()) { try { ta.focus(); } catch { /* ignore */ } }
        try { if (typeof opts.onDone === 'function') opts.onDone(); } catch { /* ignore */ }
    };
    const onKey = (e) => {
        if (e.key !== 'Escape') return;
        e.stopPropagation();
        if (guide) { try { e.preventDefault(); } catch { /* ignore */ } return; }
        close();
    };
    if (!guide) aboutRouteClose = close;
    let finishing = false;
    closeBtn.onclick = async () => {
        if (!guide) { close(); return; }
        if (finishing) return;
        finishing = true;
        closeBtn.disabled = true;
        closeBtn.textContent = '正在保存…';
        let result = { ok: true };
        try {
            if (typeof opts.onComplete === 'function') result = await opts.onComplete();
        } catch (e) { result = { ok: false, error: String((e && e.message) || e) }; }
        if (result && result.ok === false) {
            finishing = false;
            closeBtn.disabled = false;
            closeBtn.textContent = '不再显示';
            return;
        }
        finishing = false;
        closeBtn.disabled = false;
        closeBtn.textContent = '不再显示';
        close();
    };
    modal.addEventListener('pointerdown', (e) => { if (e.target === modal && !guide) close(); });

    const fill = () => {
        if (!manifestPromise) {
            const manUrl = new URL('../manifest.json', import.meta.url).href;
            manifestPromise = fetch(manUrl, { cache: 'no-store' }).then((r) => r.json()).catch(() => null);
        }
        manifestPromise.then((m) => {
            const ver = modal.querySelector('.ofai-about-ver');
            if (ver && m && m.version) ver.textContent = 'v' + m.version;
            const home = modal.querySelector('.ofai-about-home');
            if (!home) return;
            const row = home.closest('.ofai-about-line');
            if (m && m.homePage && !/REPLACE/.test(m.homePage)) {
                const a = document.createElement('a');
                a.href = m.homePage;
                a.target = '_blank';
                a.rel = 'noopener noreferrer';
                a.textContent = m.homePage.replace(/^https?:\/\//, '');
                home.replaceChildren(a);
                row.style.display = '';
            } else if (row) row.style.display = 'none';
        });
    };

    return { modal, closeBtn, onKey, fill };
}

function buildOnboardingEjsNotice(opts = {}) {
    const notice = document.createElement('div');
    notice.className = 'ofai-ab-callout ofai-ob-ejs';
    notice.id = 'ofai-ob-ejs-notice';
    notice.setAttribute('role', 'note');
    notice.setAttribute('aria-label', '提示词模板联动提醒');
    const ico = document.createElement('span');
    ico.className = 'ofai-ab-callout-ico';
    ico.innerHTML = iconSvg('alert-triangle', 17);
    const copy = document.createElement('div');
    copy.className = 'ofai-ob-ejs-copy';
    const t = document.createElement('div');
    t.className = 'ofai-ab-callout-title';
    t.textContent = String(opts.title || '');
    const d = document.createElement('div');
    d.className = 'ofai-ab-callout-text ofai-ob-ejs-detail';
    d.textContent = String(opts.detail || '');
    copy.append(t, d);
    notice.append(ico, copy);
    return notice;
}

/**
 * 给已经打开的首次引导最后一页补上联动提醒。上游提示词模板是异步挂全局的：
 * 引导先打开、它后完成初始化时，不能继续显示没有提醒的最后一页，也不能因此重开弹窗。
 * 幂等：同一份引导只插一张，返回 true 表示此刻卡片确实在文档里。
 */
export function attachOnboardingEjsNotice(opts = {}) {
    const modal = document.getElementById(MODAL_ID);
    if (!modal || !modal.classList.contains('ofai-onboarding-about')) return false;
    const body = modal.querySelector('.ofai-about-body');
    if (!body) return false;
    if (body.querySelector('#ofai-ob-ejs-notice')) return true;
    const tabs = body.querySelector('.ofai-ab-tabs');
    if (!tabs) return false;
    body.insertBefore(buildOnboardingEjsNotice(opts), tabs);
    return true;
}
