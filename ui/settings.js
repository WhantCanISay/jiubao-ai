import { DEFAULT_SETTINGS, OFAI, toast } from '../src/state.js';
import { failToast } from './log.js';
import {
    applyChromePrefsFromSettings, ensurePersistentStorage, isEphemeralStorage,
    exportSessionBlob, importFromUserFile,
    listWorkspaces, loadWsPolicy, refreshStorageInfo, saveSettings, saveWsPolicy,
} from '../src/persist.js';
import { $, adjustLayout, applyDarkMode, currentThemeMode, pinModalToVisualViewport, showConfirm } from './dom.js';
import { listMainApiPresetOptions, listWorkerCompletionPresetOptions, migrateStoredPresetSettings } from '../src/env.js';
import { AUTO_APPLY_REGION_META, normalizeAutoApplyRegions } from '../src/apply-policy.js';
import { DEFAULT_WS_POLICY, getWsPolicy } from '../src/ws-policy.js';
import { formatFetchRoutes, parseFetchRoutes } from '../src/net.js';
import { mountInputShield, restoreTavernFocusIfDesktop } from './shield.js';
import { EJS_NOTICE_LINE, ejsAvailable, ejsTemplateGuideHtml, maybeShowEjsNotice } from '../src/ejs-support.js';
import { buildCollabSection, buildRecommendedAgentsSection } from './settings-agents.js';
import { iconEl, iconSvg } from './icons.js';
import { syncScreenModeFromDom } from './screen-mode.js';
import { setLowMemoryMode, setSafeBootMode } from '../src/low-memory.js';
import { getDeepSeekKeyStatus, readAccountDeepSeekKey, readLocalDeepSeekKey, writeLocalDeepSeekKey } from '../src/deepseek-key.js';
import { isOfaiRouterStarted, isOfaiRouteApplying, pushOfaiOverlay, replaceOfaiOverlay, backOfaiOverlay, dismissOfaiOverlay, inspectOfaiRoute } from './hash-router.js';

function toggleEl(active) {
    const el = document.createElement('div');
    el.className = 'ofai-setting-toggle' + (active ? ' active' : '');
    return el;
}

/* ── 静默设置（首次使用友好）──────────────────────────────────────────────
 * 默认画面只留「图标 + 短标签 + 控件」；原来说明文字收进标签旁的小 ⓘ，点一下才展开。
 * 这不是删功能：所有原说明仍在 DOM 里，便于搜索/无障碍朗读；危险开关另有小标签。
 * 依据：渐进披露（先常用项，低频解释按需出现）、识别而非记忆、列表短标签。 */
const QUIET_LABELS = Object.freeze({
    '流式传输': '边生成边显示',
    '两台设备同时发送时只让先到的发': '多端发送防重复',
    '以纯文本调用工具': '纯文本工具调用',
    '自动命名会话': '自动起会话标题',
    '世界书增删后自动刷新列表': '世界书变动后刷新列表',
    '允许 AI 修改权限文件': 'AI 可修改权限',
    '允许通过酒馆服务器抓取网页和搜索': '经酒馆服务器抓取与搜索',
    '扩展内全局 API 预设': '默认 API 预设',
    '最大上下文（tokens）': '上下文窗口',
    '自动压缩上下文': '上下文自动压缩',
    '子 Agent 补全预设': '子 Agent 预设',
    '发送最近几轮对话': '发送最近几轮',
    '保留完整过程的轮数': '保留完整明细轮数',
    '启用压缩': '压缩较早的工具明细',
    '同时运行的子 Agent 上限': '并行子 Agent 上限',
    '每轮派遣次数上限': '每轮派遣上限',
    '保存当前接口为卡片': '新建推荐',
    '工作区文件大小上限': '工作区空间上限',
});
const QUIET_TAGS = Object.freeze({
    '自动摘要压缩': ['推荐', 'ok', 'check'],
    '严格沙盒': ['推荐', 'ok', 'check'],
    '页面访问': ['高危', 'warn', 'alert-triangle'],
    '查看其他扩展': ['按需', 'muted', 'circle'],
    'AI 可修改权限': ['慎用', 'warn', 'alert-triangle'],
    '经酒馆服务器抓取与搜索': ['推荐', 'ok', 'check'],
});
const QUIET_SECTION_ICONS = Object.freeze({
    '外观与发送': 'sliders-horizontal', '工具调用': 'zap', '性能（手机端）': 'zap', '会话命名': 'message-square',
    '子 Agent 调度': 'layers', '上下文压缩': 'zap', '发送范围': 'layers', '接口与预设': 'zap', '推荐子 Agent': 'layers',
    '网页访问与脚本': 'globe', 'DeepSeek 搜索与语音': 'globe', '自动应用改动': 'shield',
    '工作区权限': 'shield', '协作偏好': 'message-square', '数据搬运': 'arrow-down-up',
    '存储与备份': 'database', '关于': 'info',
});

function quietInfoButton(text, aria) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ofai-info-btn';
    b.innerHTML = iconSvg('info', 13);
    // ⓘ 本身已经说明“这里有补充说明”；不再用浏览器原生 title 在鼠标停留时重复一长句。
    // 可读名称留在 aria-label，读屏仍能知道它属于哪个设置。
    b.setAttribute('aria-label', aria || ('查看' + text + '说明'));
    b.setAttribute('aria-expanded', 'false');
    return b;
}

function quietLabelLine(label) {
    if (label.parentElement && label.parentElement.classList.contains('ofai-label-line')) return label.parentElement;
    const line = document.createElement('div');
    line.className = 'ofai-label-line';
    label.parentNode.insertBefore(line, label);
    line.appendChild(label);
    return line;
}

function quietWireToggle(tog) {
    if (!tog || tog.dataset.ofaiSwitch) return;
    tog.dataset.ofaiSwitch = '1';
    tog.setAttribute('role', 'switch');
    tog.tabIndex = 0;
    const sync = () => tog.setAttribute('aria-checked', tog.classList.contains('active') ? 'true' : 'false');
    sync();
    try { new MutationObserver(sync).observe(tog, { attributes: true, attributeFilter: ['class'] }); } catch { /* ignore */ }
    tog.addEventListener('keydown', (e) => {
        if (e.key !== ' ' && e.key !== 'Enter') return;
        e.preventDefault();
        tog.click();
    });
}

function quietifySettings(modal, paneOf, cats) {
    if (!modal) return;
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

    // 每个分类的页首：一枚大图标 + 短标题/短副题，给初次打开的人一个定位锚。
    for (const pane of Object.values(paneOf)) {
        if (!pane) continue;
        const c = cats.find((x) => x.id === pane.dataset.cat);
        if (c && !pane.querySelector(':scope > .ofai-quiet-hero')) {
            const hero = document.createElement('div');
            hero.className = 'ofai-quiet-hero';
            hero.innerHTML = '<span class="ofai-quiet-hero-icon" aria-hidden="true">' + iconSvg(c.icon, 22) + '</span>'
                + '<span class="ofai-quiet-hero-text"><span class="ofai-quiet-hero-title"></span><span class="ofai-quiet-hero-sub"></span></span>';
            hero.querySelector('.ofai-quiet-hero-title').textContent = c.title;
            hero.querySelector('.ofai-quiet-hero-sub').textContent = c.desc;
            pane.prepend(hero);
        }
    }

    // 节标题：只留小图标 + 短名；整节的长导语折到标题旁的 ⓘ。
    for (const section of modal.querySelectorAll('.ofai-setting-section')) {
        const head = section.querySelector(':scope > .ofai-setting-section-title');
        if (!head) continue;
        if (!head.dataset.ofaiQuiet) {
            const title = norm(head.textContent);
            head.dataset.ofaiQuiet = '1';
            head.textContent = '';
            const ico = document.createElement('span');
            ico.className = 'ofai-quiet-section-ico';
            ico.innerHTML = iconSvg(QUIET_SECTION_ICONS[title] || 'circle', 14);
            const txt = document.createElement('span');
            txt.className = 'ofai-quiet-section-text';
            txt.textContent = title;
            head.append(ico, txt);
        }
        const intro = [...section.children].find((el) => el.classList.contains('ofai-setting-desc') && !el.classList.contains('ofai-ejs-guide'));
        // keep-desc 是明确要常显的短句（例如权限开关怎么生效）；不再把它折进 ⓘ 充数。
        if (intro && !intro.classList.contains('ofai-keep-desc') && !head.querySelector(':scope > .ofai-info-btn')) {
            intro.classList.add('ofai-row-note');
            const b = quietInfoButton(norm(head.textContent), '展开本组说明');
            b.onclick = () => {
                const open = section.classList.toggle('is-note-open');
                b.setAttribute('aria-expanded', open ? 'true' : 'false');
                b.setAttribute('aria-label', open ? '收起本组说明' : '展开本组说明');
            };
            head.appendChild(b);
        }
    }

    // 设置行：长段落 → ⓘ 弹出；标签换成人话短名；危险/推荐开关加小语义标。
    for (const row of modal.querySelectorAll('.ofai-setting-row')) {
        if (row.classList.contains('ofai-quiet-inline-group')) continue;
        const label = row.querySelector('.ofai-setting-label');
        if (!label) continue;
        const oldLabel = norm(label.textContent);
        if (QUIET_LABELS[oldLabel]) {
            label.dataset.ofaiAlias = oldLabel;
            label.textContent = QUIET_LABELS[oldLabel];
        }
        const shortLabel = norm(label.textContent);
        const desc = row.querySelector(':scope > div > .ofai-setting-desc') || row.querySelector(':scope > .ofai-setting-desc');
        if (desc && !desc.classList.contains('ofai-keep-desc')) {
            row.classList.add('ofai-quiet-row');
            desc.classList.add('ofai-row-note');
            const line = quietLabelLine(label);
            if (!line.querySelector(':scope > .ofai-info-btn')) {
                const b = quietInfoButton(shortLabel, '查看「' + shortLabel + '」说明');
                b.onclick = () => {
                    const open = row.classList.toggle('is-note-open');
                    b.setAttribute('aria-expanded', open ? 'true' : 'false');
                };
                line.appendChild(b);
            }
        }
        const tag = QUIET_TAGS[oldLabel];
        if (tag) {
            const line = quietLabelLine(label);
            const chip = document.createElement('span');
            chip.className = 'ofai-quiet-tag ofai-quiet-tag-' + tag[1];
            chip.innerHTML = iconSvg(tag[2], 11) + '<span></span>';
            chip.lastElementChild.textContent = tag[0];
            line.appendChild(chip);
        }
    }

    // 其余静态说明（子组提示等）也默认收起，避免漏网的“小字墙”。
    for (const d of modal.querySelectorAll('.ofai-setting-desc')) {
        if (d.classList.contains('ofai-keep-desc') || d.classList.contains('ofai-ejs-guide')) continue;
        d.classList.add('ofai-row-note');
    }
    for (const tog of modal.querySelectorAll('.ofai-setting-toggle')) quietWireToggle(tog);
}

/**
 * 把一段文字转义后再拼进 innerHTML。
 *
 * 为什么这一节必须转义、别处不用：这一节的正文是**模板写法**，里面天然带 `<` `>`：
 * `<%= ofai.workspace.name %>` 直接塞进 innerHTML 会被浏览器当成一个叫 `%=` 的怪标签吃掉，
 * 用户看到的就不是能抄的那一行了。转义之后是纯文本，抄下来一模一样。
 */
function escapeHtml(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/** 字节数说成人话。1.5 MB / 2.3 GB 这种，比一串数字好读。 */
function formatBytes(n) {
    const b = Number(n);
    if (!Number.isFinite(b) || b < 0) return '未知';
    if (b < 1024) return b + ' B';
    if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
    if (b < 1073741824) return (b / 1048576).toFixed(1) + ' MB';
    return (b / 1073741824).toFixed(2) + ' GB';
}

/**
 * 「一致性检查」的报告正文（纯文字，一行一行）。
 *
 * 刻意做成**纯文字、可整段复制**（等宽字体 + 不折叠空白）：用户要能把它贴给我看。
 * 内容全部来自 selfCheckAccountSync() 的返回值，这里不加工、不加形容词 ——
 * 这一屏的价值就在于"数是从哪来的、两边各是多少"都摆在明面上。
 *
 * 单独抽成一个不碰 DOM 的函数，是为了能让测试台把正文念出来核对措辞：
 * 报告里"字节/字符数"这种口径说错一次，用户就会以为磁盘占用只有那么点
 * （真机上 133 个实体占盘 83,489,331 字节，而这个口径给 50,127,552）。
 */
export function buildSelfCheckText(rep) {
    const L = [];
    L.push('【结论】' + String(rep.verdictText || '').replace(/\*\*/g, ''));
    L.push('');
    L.push('【逐类对比】');
    (rep.compare || []).forEach((c) => {
        L.push('  ' + c.label.padEnd(4, '　') + ' 本机 ' + c.local + ' ' + (c.unit || '') + ' ↔ 服务器 ' + c.remote + ' ' + (c.unit || '')
            + '   ' + (c.same ? '一致' : '不一致'));
    });
    L.push('');
    L.push('【指纹】');
    L.push('  本机内容指纹（整库）  ' + (rep.local.digest || '(空)'));
    L.push('  本机条目总指纹        ' + (rep.local.entitiesDigest || '(空)'));
    L.push('  服务器条目总指纹      ' + (rep.remote.entitiesDigest || '(无)'));
    L.push('  服务器清单中的指纹    ' + (rep.remote.digest || '(空)'));
    L.push('');
    L.push('【布局】');
    L.push('  本机：' + rep.local.layout.text);
    L.push('  服务器：' + rep.remote.layout.text);
    L.push('');
    // 这一节量的是**字符数**（JavaScript 字符串长度／UTF-16 码元个数），不是磁盘占用。
    // 服务器清单里每条实体的 size 存的就是这个口径，两边都按它算，所以对比是有效的；
    // 一旦"顺手修正"成真正的 UTF-8 字节数，服务器上已经存着的清单立刻对不上，
    // 会逼用户把所有数据重推一遍 —— 所以这里只把话说准，绝不动算法（account-sync.js
    // 的 entityUploadBytes 是 `return json.length`）。中文按 UTF-8 落盘会更大：
    // 真机上 133 个实体占盘 83,489,331 字节（约 79.6 MB），而这个口径给出 50,127,552。
    L.push('【字符数】');
    L.push('  字符，按各条实体的 JSON 字符串长度求和） ' + formatBytes(rep.local.bytes) + '（' + rep.local.bytes + ' 字符，按各条实体 JSON 的字符串长度相加）');
    L.push('  服务器新版 ' + (rep.remote.entityIndexAvailable
        ? (formatBytes(rep.remote.bytes) + '（' + rep.remote.bytes + ' 字符，按清单中各条目的 size 求和）')
        : '未知（清单里没有条目索引，没有逐条大小可求和）'));
    L.push('  这两行以相同方式统计字符数，**不等于磁盘占用**：中文字符以 UTF-8 编码写入磁盘时会占用更多空间。'
        + '本次实测 133 个实体共占用约 83.5 MB，约为 47.8 MB 的 1.7 倍。');
    if (rep.remote.revision) L.push('  服务器备份版本号（revision） ' + rep.remote.revision);
    const d = rep.diff || {};
    if ((d.missing || []).length || (d.extra || []).length || (d.differing || []).length) {
        L.push('');
        L.push('【差在哪】');
        if ((d.missing || []).length) L.push('  仅服务器有（' + d.missing.length + ' 条）：' + d.missing.join('、'));
        if ((d.extra || []).length) L.push('  仅本机有（' + d.extra.length + ' 条）：' + d.extra.join('、'));
        if ((d.differing || []).length) L.push('  两端都有但内容不同（' + d.differing.length + ' 条）：' + d.differing.join('、'));
    }
    L.push('');
    L.push('【判断依据】');
    (rep.evidence || []).forEach((e) => L.push('  · ' + e));
    L.push('');
    L.push('（核对时间： ' + new Date(rep.at).toLocaleString() + '）');
    return L.join('\n').replace(/\*\*/g, '');
}

/**
 * 「待上传（尚未备份）」这一行的文案。
 *
 * 计划 §7 的口径，逐条落在这几行分支上：
 *   · 有 N 条没传 → 显示 N（**真实数字**）；
 *   · 全部一致   → 显示 0 并说清判据（逐条比过 digest 与 size）；
 *   · 算不出来   → 如实说"算不出来"，**绝不显示 0** 冒充"都备份好了"。
 * 这是**纯函数**（不碰 DOM）：测试台直接念它，措辞一处定义、界面与断言同源。
 */
/**
 * 把"为什么数不出来"翻成人话。
 * 底层报错是英文（`signal timed out`、`Failed to fetch`、`404`…），用户既不懂也不想懂；
 * 界面上只留"哪一步没成"，具体原文在日志面板里（addLog 那条）。
 */
function plainReason(why) {
    const t = String(why || '').trim();
    if (!t) return '未配置同步地址';
    if (/timed out|timeout|AbortError/i.test(t)) return '服务器响应超时';
    if (/\b404\b/.test(t)) return '服务器上未找到备份';
    if (/\b50[0234]\b|bad gateway|service unavailable/i.test(t)) return '服务器暂时繁忙';
    if (/Failed to fetch|NetworkError|network/i.test(t)) return '网络连接中断';
    // 纯英文原文一律不往界面上摆（这是本次的硬口径）
    if (/^[\x20-\x7e]+$/.test(t)) return '服务器清单读取失败';
    return t;
}

export function buildPendingUploadText(info) {
    const i = info || {};
    // 反向控制（生产永不设置）：待上传条数永远报 0 —— "都备份好了"的假象。
    // 它破坏的是**喂给文案的输入**，所以标题/数字/说明三条断言会一起红。
    if (globalThis.__ofaiBreakPendingAlwaysZero === true) {
        return '已全部上传';
    }
    if (i.known === true && Number(i.count) === 0) {
        return '已全部上传';
    }
    if (i.known === true && Number(i.count) > 0) {
        return Number(i.count) + ' 条仅在本机 · 共 ' + Number(i.total) + ' 条';
    }
    // known !== true：算不出来。这里**必须**把"不等于已备份"说出来 ——
    // 用户被"界面显示已同步、其实本机什么都没有"坑过一次（见 truth-claims-audit.md）。
    const why = String(i.unreachableReason || '');
    const whyNotIndex = /没有条目索引/.test(String(i.text || ''));
    let reason;
    if (whyNotIndex) reason = '服务器清单里没有条目索引';
    else if (!why || why === '没有配置同步地址') reason = '没有配置同步地址';
    else reason = plainReason(why);
    return '未知：' + reason + '；仍可能未上传';
}

/**
 * 存储页顶部安全条的唯一判据。纯函数便于逐态验证：
 * 关漫游=只在本机；开着但有待上传=只警告那些未上传内容；全已上传=绿色可恢复；
 * 刚切换/还没统计=中性核对中，不提前用黄色下结论。
 */
export function storageSafetyPresentation(enabled, info, checking = false) {
    if (!checking && !enabled) {
        return { tone: 'warn', icon: 'alert-triangle', title: '漫游未开启 · 文件只在本机', desc: '清浏览器数据会丢失' };
    }
    if (checking || !info) {
        return { tone: 'checking', icon: 'refresh-cw', title: '正在核对上传状态…', desc: '暂不能确认是否可从账号恢复' };
    }
    if (info.known === true && Number(info.count) === 0) {
        return { tone: 'ok', icon: 'shield', title: '漫游已开启 · 文件有账号副本', desc: '换设备或清浏览器后可恢复' };
    }
    if (info.known === true) {
        return { tone: 'warn', icon: 'alert-triangle', title: '漫游已开启 · ' + Number(info.count) + ' 条未上传', desc: '清浏览器数据会丢失这些内容' };
    }
    return { tone: 'warn', icon: 'alert-triangle', title: '漫游已开启 · 上传状态未知', desc: '清除前请重新统计，确认已上传' };
}

function showSelfCheckReport(rep) {
    const existing = $('ofai-selfcheck-modal');
    if (existing) existing.remove();
    const modal = document.createElement('div');
    modal.className = 'ofai-confirm-modal';
    modal.id = 'ofai-selfcheck-modal';
    // 关闭入口收口成一个（关闭按钮 / 点遮罩）：关掉自检报告后光标还给酒馆那边
    // （手机不还，免得软键盘自己弹出来）。
    const closeModal = () => { modal.remove(); restoreTavernFocusIfDesktop(); };
    const box = document.createElement('div');
    box.className = 'ofai-confirm-box';
    box.style.maxWidth = '640px';
    box.style.width = '92vw';

    const title = document.createElement('div');
    title.className = 'ofai-confirm-text';
    title.style.fontWeight = '600';
    const head = {
        ok: '一致性检查：一致',
        mismatch: '一致性检查：不一致',
        unreadable: '一致性检查：未能读取服务器数据',
        'no-remote': '一致性检查：服务器上没有备份',
        unknown: '一致性检查：无法逐条比对',
    };
    title.textContent = head[rep.verdict] || '一致性检查';

    const body = document.createElement('pre');
    body.style.whiteSpace = 'pre-wrap';
    body.style.maxHeight = '60vh';
    body.style.overflow = 'auto';
    body.style.textAlign = 'left';
    body.style.font = '12px/1.6 ui-monospace, Consolas, monospace';
    body.style.margin = '8px 0 0';
    body.style.userSelect = 'text';
    body.textContent = buildSelfCheckText(rep);

    const btns = document.createElement('div');
    btns.className = 'ofai-confirm-btns';
    const copyBtn = document.createElement('button');
    copyBtn.className = 'ofai-confirm-yes';
    copyBtn.textContent = '复制报告';
    copyBtn.onclick = async () => {
        try {
            await navigator.clipboard.writeText(body.textContent);
            toast('success', '报告已复制');
        } catch {
            // 剪贴板可能不给用（非安全上下文 / 没授权）；报告本身可以手动选中复制。
            toast('info', '复制失败，可选中上方文字手动复制。');
        }
    };
    const close = document.createElement('button');
    close.className = 'ofai-confirm-no';
    close.textContent = '关闭';
    close.onclick = () => closeModal();
    btns.appendChild(copyBtn);
    btns.appendChild(close);
    box.appendChild(title);
    box.appendChild(body);
    box.appendChild(btns);
    modal.appendChild(box);
    modal.onclick = (e) => { if (e.target === modal) closeModal(); };
    document.body.appendChild(modal);
    mountInputShield(modal);
    pinModalToVisualViewport(modal);
    return modal;
}

/**
 * 面板建好后由 showSettings() 装进来的"导航钩子"：(section, hl) → 滚到那一节。
 * 不装的时候（面板没建过 / 已经关掉）调用方拿到 false，老老实实停在默认页。
 */
let navigateSettings = null;

/**
 * 打开设置面板并**定位到某一节**。
 *
 * 为什么需要它：正文里的设置链接（`ofai://settings/<节>?hl=词`）以前只调 showSettings()，
 * 于是点哪一条都只是把面板打开在默认页 —— 用户的原话是「点开之后依然是默认界面」。
 * 这里把"打开"和"定位"分开：打开是 showSettings()，定位交给面板里那个 navigateSettings。
 *
 * section 可以是分类 id（general/context/model/net/ws/store/about）、分类中文名，
 * 也可以直接是某一节的标题或某一行上的字；hl 是兜底线索（AI 常把节名写得比界面标题长）。
 */
export async function openSettingsAt({ section = '', hl = '' } = {}) {
    await showSettings({ fromRoute: true });
    // 面板是异步收尾的（等样式、等卡片分组），给它一点时间再滚
    await new Promise((r) => setTimeout(r, 120));
    try {
        const hit = navigateSettings ? navigateSettings(String(section || ''), String(hl || '')) : false;
        if (!hit && isOfaiRouterStarted() && !isOfaiRouteApplying()) {
            pushOfaiOverlay('settings', isSettingsMobile() ? null : 'general', { claim: true });
        }
        return hit;
    } catch {
        return false;
    }
}

/* ── 「点完立刻有东西」的壳子 ──────────────────────────────────────────────
 * 面板要建上千个节点（各节的开关、卡片、导航），实测同步跑 10~20 ms —— 正好卡在
 * 16 ms 的帧预算上，点一下会晚一帧才动。所以先亮一个和面板同色的壳子（一次 class 切换），
 * 等这一帧画出去再建真面板；建好把壳子换下来。
 */
let settingsVeilEl = null;
export const SETTINGS_COVER_MS = 280;
let settingsVeilShownAt = 0;
let settingsVeilHideTimer = 0;

const SETTINGS_MOBILE_MQ = '(max-width: 720px)';

function buildSettingsVeil() {
    const veil = document.createElement('div');
    veil.className = 'ofai-settings-modal ofai-settings-veil';
    veil.id = 'ofai-settings-veil';
    veil.setAttribute('aria-hidden', 'true');
    const panel = document.createElement('div');
    panel.className = 'ofai-settings-panel';
    /* 骨架的内边距：桌面是"居中的一张卡"，留 16px 才不像贴边；
     * 手机稍后在 CSS 里整块铺满（见 panel.css 的 .ofai-settings-veil 那条），
     * 这里不再内联写死 —— 内联会盖住媒体查询，于是"手机上一上来还是模态小窗"。 */
    if (!isSettingsMobile()) panel.style.padding = '16px';
    const shell = document.createElement('div');
    shell.className = 'ofai-sm-skeleton';
    for (let i = 0; i < 6; i++) {
        const bar = document.createElement('div');
        bar.className = 'ofai-sm-skeleton-row';
        bar.style.width = (52 + ((i * 17) % 40)) + '%';
        shell.appendChild(bar);
    }
    panel.appendChild(shell);
    veil.appendChild(panel);
    return veil;
}

/** 是不是手机那套（整屏）设置形态。断点与真面板同一个（720px），不能各写一份。 */
function isSettingsMobile() {
    try { return !!(window.matchMedia && window.matchMedia(SETTINGS_MOBILE_MQ).matches); }
    catch { return false; }
}

export function primeSettingsVeil(opts = {}) {
    const fromManager = opts.fromManager === true;
    if (settingsVeilEl && settingsVeilEl.isConnected) {
        syncSettingsVeilForm(fromManager);
    } else {
        if (!settingsVeilEl) settingsVeilEl = buildSettingsVeil();
        syncSettingsVeilForm(fromManager);
        if (!settingsVeilEl.isConnected) document.body.appendChild(settingsVeilEl);
    }
    // 手指按下的那一拍就把骨架亮出来并开始从右覆盖：不等动态 import、不等 rAF。
    if (opts.show === true && settingsVeilEl && !settingsVeilEl.classList.contains('on')) {
        if (settingsVeilHideTimer) { clearTimeout(settingsVeilHideTimer); settingsVeilHideTimer = 0; }
        settingsVeilEl.classList.remove('ofai-settings-off');
        settingsVeilEl.classList.add('on');
        settingsVeilShownAt = performance.now();
    }
}

/**
 * 让骨架跟真面板同一个形态：手机上从一开始就整屏。
 *
 * 以前的毛病（用户口径）："打开设置，先看见一个小窗，加载完才变全屏"——
 * 骨架走的是 `.ofai-settings-modal` 的通用样式（居中、圆角、四周留白、max-width 上限），
 * 而真面板在手机上挂 `.ofai-settings-mobile` 才是整屏。两边不是同一个形态，中间那一帧就成了"弹一下"。
 * 这里把同一个类挂到骨架上（断点判据也同源），CSS 那边一条规则就够，不必再抄一份几何。
 */
function syncSettingsVeilForm(fromManager = false) {
    if (!settingsVeilEl) return;
    const mobile = isSettingsMobile();
    settingsVeilEl.classList.toggle('ofai-settings-mobile', mobile);
    settingsVeilEl.classList.toggle('ofai-settings-over-manager', mobile && fromManager === true);
    const panel = settingsVeilEl.firstElementChild;
    if (panel) {
        if (mobile) panel.style.removeProperty('padding');
        else panel.style.padding = '16px';
    }
}

function hideSettingsVeil(immediate = false) {
    if (!settingsVeilEl) return;
    if (settingsVeilHideTimer) { clearTimeout(settingsVeilHideTimer); settingsVeilHideTimer = 0; }
    const remove = () => { try { settingsVeilEl.classList.remove('on'); settingsVeilEl.classList.remove('ofai-settings-over-manager'); } catch { /* */ } };
    if (immediate || !settingsVeilEl.classList.contains('ofai-settings-mobile')) { remove(); return; }
    const remain = Math.max(0, SETTINGS_COVER_MS - (performance.now() - settingsVeilShownAt));
    if (remain <= 0) { remove(); return; }
    settingsVeilHideTimer = setTimeout(() => { settingsVeilHideTimer = 0; remove(); }, remain);
}

/** 手指按下骨架开始滑入，但最终没形成点击（滚动/取消）：把骨架和覆盖态收回去。 */
export function cancelSettingsVeilPrime() {
    if (settingsVeilHideTimer) { clearTimeout(settingsVeilHideTimer); settingsVeilHideTimer = 0; }
    try {
        if (settingsVeilEl) { settingsVeilEl.classList.remove('on'); settingsVeilEl.classList.remove('ofai-settings-over-manager'); }
        document.body.classList.remove('ofai-settings-over-manager');
        const host = document.querySelector('.ofai-sm-under-settings');
        if (host) host.classList.remove('ofai-sm-under-settings');
    } catch { /* */ }
    settingsVeilShownAt = 0;
}

function afterPaint() {
    return new Promise((resolve) => {
        if (typeof requestAnimationFrame !== 'function') { setTimeout(resolve, 16); return; }
        requestAnimationFrame(() => setTimeout(resolve, 0));
    });
}

export async function showSettings(opts = {}) {
    const mobile = isSettingsMobile();
    const fromManager = mobile && opts && opts.fromManager === true;
    if (opts.fromRoute !== true && isOfaiRouterStarted() && !isOfaiRouteApplying()) {
        pushOfaiOverlay('settings', mobile ? null : 'general', { claim: true });
    }
    const prevRouteSilent = settingsRouteSilent;
    settingsRouteSilent = true;
    try { primeSettingsVeil({ fromManager }); } catch { /* 壳子建不起来就直接建面板 */ }
    if (settingsVeilEl && !settingsVeilEl.classList.contains('on')) {
        if (settingsVeilHideTimer) { clearTimeout(settingsVeilHideTimer); settingsVeilHideTimer = 0; }
        settingsVeilEl.classList.remove('ofai-settings-off');
        settingsVeilEl.classList.add('on');
        settingsVeilShownAt = performance.now();
    }
    await afterPaint();
    // 手机端先让整块骨架把 260~280ms 的覆盖滑入演完，再建重 DOM：首帧先有反应，后续内容再填。
    if (mobile) {
        const remain = SETTINGS_COVER_MS - (performance.now() - settingsVeilShownAt);
        if (remain > 0) await new Promise((r) => setTimeout(r, remain));
    }
    let handingOff = false;
    try {
        const result = await showSettingsInner({ ...(opts || {}), fromManager });
        // showSettingsInner 正常返回只代表 DOM 已建完并把 reveal 排进了下一帧，
        // 此时真面板仍带 ofai-building（内联 visibility:hidden）。骨架必须继续盖着，
        // 由 reveal() 在同一个任务里“摘 building/恢复可见”再调用 hideSettingsVeil()；
        // 若这里按旧逻辑立刻收骨架，重帧期间就会出现骨架没了、真面板还没放行的空窗。
        handingOff = true;
        return result;
    } finally {
        settingsRouteSilent = prevRouteSilent;
        if (!handingOff) hideSettingsVeil();
    }
}

let settingsRouteSilent = false;
let settingsRouteApi = null;
/** 给统一路由的适配器：空分类只恢复设置层；有分类时切到该页（手机/桌面共用同一份 DOM）。 */
export function applySettingsRoute(category = null) {
    const id = category == null ? null : String(category);
    if (!settingsRouteApi || !document.getElementById('ofai-settings-modal')) return false;
    if (id == null) {
        if (isSettingsMobile()) settingsRouteApi.go(null, { fromRoute: true });
        return true;
    }
    return settingsRouteApi.go(id, { fromRoute: true });
}
/** 地址栏后退/前进撤销设置层：直接收掉真实面板，不再反向写 history。 */
export function closeSettingsForRoute() {
    try { settingsRouteApi && settingsRouteApi.close(); } catch { /* */ }
    settingsRouteApi = null;
}
async function showSettingsInner(opts = {}) {
    const existing = $('ofai-settings-modal');
    if (existing) existing.remove();
    const modal = document.createElement('div');
    modal.className = 'ofai-settings-modal';
    modal.id = 'ofai-settings-modal';
    // 建的过程中先不画。**必须是内联的 visibility**，不能用 CSS 类：
    // 我们要等的恰恰就是「样式表还没到」这种情况 —— 那时候 CSS 类自己也不生效，藏不住。
    // ofai-building 这个类只当状态标记（调试和自动化测试看得见），不再承担隐藏。
    modal.classList.add('ofai-building');
    modal.style.visibility = 'hidden';
    // 设置打开期间关掉浏览器对根滚动容器的横向越界手势，避免在输入框/滑块等内部控件上
    // 右滑时被浏览器当成历史后退把整页划走；设置打开期间统一由设置自己的手势处理返回。
    const prevHtmlOverscrollX = document.documentElement.style.overscrollBehaviorX;
    const prevBodyOverscrollX = document.body.style.overscrollBehaviorX;
    document.documentElement.style.overscrollBehaviorX = 'none';
    document.body.style.overscrollBehaviorX = 'none';
    if (opts && opts.fromManager === true && isSettingsMobile()) {
        modal.classList.add('ofai-settings-over-manager');
        document.body.classList.add('ofai-settings-over-manager');
    }
    // 关闭入口收口成一个（关闭按钮 / 点遮罩）：关掉设置面板后光标还给酒馆那边
    // （手机不还，免得软键盘自己弹出来）。
    // 注意「恢复默认设置」那里的 modal.remove() **不**走这里 —— 那是关掉后立刻
    // 重新 showSettings()，属于重画不是关闭，在那儿还焦点等于把用户刚打开的
    // 设置面板的焦点语境打回酒馆。
    let closing = false;
    const disposeModal = () => {
        if (!modal.isConnected) return;
        if (settingsRouteApi && settingsRouteApi.modal === modal) settingsRouteApi = null;
        modal.remove();
        document.documentElement.style.overscrollBehaviorX = prevHtmlOverscrollX;
        document.body.style.overscrollBehaviorX = prevBodyOverscrollX;
        document.body.classList.remove('ofai-settings-over-manager');
        const host = document.querySelector('.ofai-sm-under-settings');
        if (host) host.classList.remove('ofai-sm-under-settings');
        /* 关掉设置要把"现在是哪一屏"按界面重算一次。
         * 设置是从会话管理器的「设置」进来的：那一下管理器把自己变成 `.ofai-sm-behind`
         * （藏起来但没关），记账一直停在 'manager'。设置关掉之后没人再写回去，
         * body 上就留着 data-ofai-screen="manager" —— 而 CSS 里
         * `body[data-ofai-screen="manager"] .ofai-mob-bar{display:none}` 会把手机顶栏那三颗
         * 控件（会话管理器 / 把手 / 文件）永久按掉，用户看到的是"开过一次设置，顶栏就没了"。
         * 所以在这里按 DOM 实况重算：管理器藏起来了、翻页容器停在对话流 → 回 'chat'。 */
        try { syncScreenModeFromDom(); } catch { /* 重算失败不影响关面板 */ }
        restoreTavernFocusIfDesktop();
    };
    const closeModal = (animated = true, closeOpts = {}) => {
        if (closing) return;
        if (closeOpts.route !== true && isOfaiRouterStarted() && !isOfaiRouteApplying() && dismissOfaiOverlay('settings')) return;
        // 路由回调（关闭按钮 dismiss 后的 popstate、浏览器/手机返回）只是撤销路由层，
        // 不等于要立刻拔掉节点。和普通关闭走同一套手机滑出：先播完，再由 timer dispose。
        // route:true 仍保证不再反向写 history；只有 animated:false（例如恢复默认后的重画）才硬切。
        const still = reducedMotionNow() || !mqMobile.matches || typeof panel.animate !== 'function';
        if (animated === false || still) { disposeModal(); return; }
        // 只有最外层整块设置向右滑出，底下会话管理器/聊天保持不动（覆盖式退出）。
        closing = true;
        const w = Math.max(1, modal.clientWidth || window.innerWidth || 390);
        const from = currentPanelX();
        const bg = getComputedStyle(modal).backgroundColor || 'rgba(0,0,0,0.28)';
        const dur = Math.max(170, Math.round(SETTINGS_COVER_MS * Math.max(.3, (w - from) / w)));
        const ease = 'cubic-bezier(0.32, 0.72, 0, 1)';
        try { panel.animate([{ transform: 'translate3d(' + from + 'px,0,0)' }, { transform: 'translate3d(' + w + 'px,0,0)' }], { duration: dur, easing: ease, fill: 'forwards' }); } catch { disposeModal(); return; }
        try { modal.animate([{ backgroundColor: bg }, { backgroundColor: 'rgba(0,0,0,0)' }], { duration: dur, easing: 'ease-out', fill: 'forwards' }); } catch { /* 背景淡出失败仍有滑出 */ }
        setTimeout(disposeModal, dur + 40);
    };
    const panel = document.createElement('div');
    panel.className = 'ofai-settings-panel';

    /* ── 分类导航 ─────────────────────────────────────────────────────────────
       设置项从"单页滚动"改成"分类分页"。两套形态共用同一份 DOM：

       · 桌面（> 720px）：模态窗，左边一栏分类、右边只显示当前这一页。
       · 手机（≤ 720px）：整块面板铺满屏幕（不吃模态的圆角和外边距），
         先看见分类列表，点进去是二级页，标题栏左边的「‹」退回列表 ——
         和微信 / QQ 的设置是同一个操作模型。

       为什么**不是**两套代码：所有设置段只构造一次（构造在下面各节里照旧），
       只是挂进不同的 pane。手机和桌面切的只是 CSS 与一个 `ofai-drill` 类，
       不存在"两套界面的内容不一致"的问题 —— 以前那种双份 UI 最后总会有一份没人更新。
       断点取 720px：酒馆自己的手机布局在 768 附近切换，这里再窄一点，
       免得 iPad 竖屏也掉进"整屏"形态。 */
    const CATS = [
        { id: 'general', title: '通用', icon: 'sliders-horizontal', desc: '外观与发送' },
        { id: 'context', title: '上下文', icon: 'layers', desc: '历史与压缩' },
        { id: 'model', title: '模型与 API', icon: 'zap', desc: '接口与预设' },
        { id: 'net', title: '联网与工具', icon: 'globe', desc: '抓取、搜索、语音' },
        // 「权限」单独一页：这一页回答的是"AI 能动什么"，和"界面长什么样/怎么发消息"是两类事。
        // 里面两节：自动应用改动（哪些区域的写入不用确认）、工作区权限（能碰哪些路径/脚本）。
        // 以前它们一个在「通用」一个在「工作区与协作」，同一类问题被分到两页，
        // 想收紧权限得来回翻 —— 收在一页才看得清"我到底放开了多少"。
        { id: 'perm', title: '权限', icon: 'shield', desc: 'AI 能改什么' },
        { id: 'ws', title: '工作区与协作', icon: 'folder-tree', desc: '协作偏好' },
        { id: 'store', title: '存储与备份', icon: 'database', desc: '备份、导入导出' },
        { id: 'about', title: '关于', icon: 'info', desc: '版本与许可' },
    ];

    const header = document.createElement('div');
    header.className = 'ofai-settings-header';
    // 返回键只在手机形态出现（CSS 控制），桌面上它是 display:none
    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'ofai-settings-back';
    backBtn.setAttribute('aria-label', '返回设置列表');
    backBtn.innerHTML = iconSvg('arrow-left', 18);
    // 左上角固定是「设置」，不再跟着当前分类变 —— 分类名在左栏已经亮着了，
    // 标题再跟着变，用户会以为"设置"这个页面被换掉了。
    const titleEl = document.createElement('div');
    titleEl.className = 'ofai-settings-title';
    titleEl.innerHTML = '<span class="ofai-settings-title-main">设置</span>'
        + '<span class="ofai-settings-autosave" title="修改即时保存" aria-label="修改即时保存">' + iconSvg('check', 14) + '</span>';
    const titleMain = titleEl.querySelector('.ofai-settings-title-main');
    const closeBtn = document.createElement('button');
    closeBtn.className = 'ofai-settings-close';
    closeBtn.innerHTML = iconSvg('x', 18);
    closeBtn.title = '关闭';
    closeBtn.setAttribute('aria-label', '关闭设置');
    closeBtn.onclick = () => closeModal();
    header.append(backBtn, titleEl, closeBtn);

    const body = document.createElement('div');
    body.className = 'ofai-settings-body';
    const nav = document.createElement('div');
    nav.className = 'ofai-settings-nav';
    const panes = document.createElement('div');
    panes.className = 'ofai-settings-panes';
    body.append(nav, panes);

    // 手机二级页是整块覆盖层：连标题栏一起从右滑入/滑出，底下的一级「设置」标题和分类列表保持不动。
    // 只多建这一条小标题栏，不复制任何设置内容；桌面端这层 display:none，panes 移回 body 走旧布局。
    const detailLayer = document.createElement('div');
    detailLayer.className = 'ofai-settings-detail-layer';
    detailLayer.style.transform = 'translate3d(100%,0,0)';
    const detailHeader = document.createElement('div');
    detailHeader.className = 'ofai-settings-header ofai-settings-detail-header';
    const detailBackBtn = document.createElement('button');
    detailBackBtn.type = 'button'; detailBackBtn.className = 'ofai-settings-back';
    detailBackBtn.setAttribute('aria-label', '返回上一级'); detailBackBtn.innerHTML = iconSvg('arrow-left', 18);
    const detailTitleEl = document.createElement('div');
    detailTitleEl.className = 'ofai-settings-title';
    detailTitleEl.innerHTML = '<span class="ofai-settings-title-main">设置</span>'
        + '<span class="ofai-settings-autosave" title="修改即时保存" aria-label="修改即时保存">' + iconSvg('check', 14) + '</span>';
    const detailTitleMain = detailTitleEl.querySelector('.ofai-settings-title-main');
    const detailCloseBtn = document.createElement('button');
    detailCloseBtn.type = 'button'; detailCloseBtn.className = 'ofai-settings-close';
    detailCloseBtn.innerHTML = iconSvg('x', 18); detailCloseBtn.title = '关闭'; detailCloseBtn.setAttribute('aria-label', '关闭设置');
    detailHeader.append(detailBackBtn, detailTitleEl, detailCloseBtn);
    detailLayer.append(detailHeader);
    // 二级页滑入时先显示轻量骨架；滑到位后才把真 pane 点亮。避免一边滑一边给上千节点布局/栅格化。
    const detailSkeleton = document.createElement('div');
    detailSkeleton.className = 'ofai-settings-detail-skeleton';
    detailSkeleton.setAttribute('aria-hidden', 'true');
    for (let g = 0; g < 4; g++) {
        const title = document.createElement('div'); title.className = 'ofai-sdetail-title'; title.style.width = (24 + (g * 11) % 21) + '%';
        detailSkeleton.appendChild(title);
        const card = document.createElement('div'); card.className = 'ofai-sdetail-card';
        const rows = g === 1 ? 3 : 2;
        for (let r = 0; r < rows; r++) {
            const row = document.createElement('div'); row.className = 'ofai-sdetail-row';
            const ico = document.createElement('span'); ico.className = 'ofai-sdetail-ico';
            const line = document.createElement('span'); line.className = 'ofai-sdetail-line'; line.style.width = (48 + ((g * 7 + r * 13) % 32)) + '%';
            const pill = document.createElement('span'); pill.className = 'ofai-sdetail-pill';
            row.append(ico, line, pill); card.appendChild(row);
        }
        detailSkeleton.appendChild(card);
    }
    detailLayer.append(detailSkeleton);
    panel.appendChild(detailLayer);
    let detailLayerX = 0;
    let detailAnim = null;
    let gesture = null;
    let suppressClickUntil = 0;

    const paneOf = Object.create(null);
    const catMeta = new Map();
    let activeCat = null;
    let refreshCompactBudget = () => {};

    // 每一节的小字副标题（跟着大标题右侧走）。没有配的就只有大标题。
    const SECTION_SUB = {
        '外观与发送': '配色和发送方式',
        '工具调用': '兼容不支持工具调用或图片输入的模型',
        '自动应用改动': '选择无需手动确认的区域',
        '子 Agent 调度': '设置并发数量和每轮派遣次数',
        '对话历史': '控制发送给 AI 的对话历史',
        '接口与预设': '分别设置主对话的接口和子 Agent 的预设',
        '推荐子 Agent': '将常用接口和预设保存为卡片',
        '网页访问与脚本': '配置网页抓取、搜索和脚本运行环境',
        'DeepSeek 搜索与语音': '搜索、网页读取、文字识别、语音转文字',
        '协作偏好': '设置 AI 的协作方式',
        '工作区权限': '仅对当前工作区生效',
        '查看存储位置、占用和备份状态': '存在哪、会不会丢',
        '版本与授权': '版本与授权',
    };
    function reducedMotionNow() {
        try { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch { return false; }
    }
    function currentPanelX() {
        try { const t = getComputedStyle(panel).transform; if (!t || t === 'none') return 0; const m = new DOMMatrixReadOnly(t); return Number.isFinite(m.m41) ? m.m41 : 0; } catch { return 0; }
    }
    function paneViewportW() { return Math.max(1, modal.clientWidth || window.innerWidth || 390); }
    function cancelDetailAnim() { if (detailAnim) { try { detailAnim.anim && detailAnim.anim.cancel(); } catch { /* */ } detailAnim = null; } }
    function setDetailX(x, open = null, knownW = 0) {
        const w = knownW || paneViewportW();
        detailLayerX = x;
        detailLayer.style.transition = 'none';
        detailLayer.style.transform = 'translate3d(' + x + 'px,0,0)';
        detailLayer.classList.toggle('is-open', open === null ? x < w - .5 : !!open);
    }
    function currentDetailX() {
        try { const t = getComputedStyle(detailLayer).transform; if (!t || t === 'none') return detailLayerX; const m = new DOMMatrixReadOnly(t); return Number.isFinite(m.m41) ? m.m41 : detailLayerX; } catch { return detailLayerX; }
    }
    function animateDetailX(from, to, dur, onDone, knownW = 0) {
        cancelDetailAnim();
        const w = knownW || paneViewportW();
        setDetailX(from, true, w);
        if (dur <= 0 || reducedMotionNow() || typeof detailLayer.animate !== 'function') {
            setDetailX(to, to < w - .5);
            try { onDone && onDone(); } catch { /* */ }
            return;
        }
        const token = {};
        detailAnim = token;
        const anim = detailLayer.animate([
            { transform: 'translate3d(' + from + 'px,0,0)' },
            { transform: 'translate3d(' + to + 'px,0,0)' },
        ], { duration: dur, easing: 'cubic-bezier(0.32, 0.72, 0, 1)', fill: 'forwards' });
        token.anim = anim;
        anim.onfinish = () => {
            if (detailAnim !== token) return;
            detailLayer.style.transform = 'translate3d(' + to + 'px,0,0)';
            try { anim.cancel(); } catch { /* */ }
            detailAnim = null;
            detailLayerX = to;
            detailLayer.classList.toggle('is-open', to < w - .5);
            try { onDone && onDone(); } catch { /* */ }
        };
        anim.oncancel = () => { if (detailAnim === token) detailAnim = null; };
    }

    /** 只改导航选中/显示哪一页/标题；动画由 goCat 或手势控制器另行驱动。 */
    const finalizeCatState = (id, opts = {}) => {
        activeCat = id;
        for (const [cid, meta] of catMeta) {
            const on = cid === id;
            meta.item.classList.toggle('active', on);
            meta.item.setAttribute('aria-current', on ? 'page' : 'false');
                // 手机滑入动画期间骨架顶着，先不点亮真 pane；到位后再一次性显示真内容。
                meta.pane.classList.toggle('active', on && opts.applyPane !== false);
        }
        // ofai-drill = 逻辑上已在二级页。手机端的视觉覆盖由 detailLayer 的 transform 负责；
        // 这个类保留给状态/读屏/旧测试，不再用 display:none 把一级列表硬切掉。
        modal.classList.toggle('ofai-drill', !!id);
        applyTitle();
    };

    const goCat = (id, opts = {}) => {
        if (closing) return;
        const mobile = mqMobile.matches;
        const prev = activeCat;
        if (!opts.fromRoute && !settingsRouteSilent && isOfaiRouterStarted() && !isOfaiRouteApplying()) {
            const cur = inspectOfaiRoute();
            const routed = cur.hash.stack.some((e) => e && e.kind === 'settings');
            if (mobile) {
                if (id && !prev) {
                    pushOfaiOverlay('settings', id, { claim: true, sameLayer: routed, reconcile: false });
                } else if (!id && prev) {
                    if (backOfaiOverlay('settings', null)) return;
                } else if (id && id !== prev) {
                    if (routed) replaceOfaiOverlay('settings', id);
                    else pushOfaiOverlay('settings', id, { claim: true, reconcile: false });
                }
            } else if (id) {
                if (routed) replaceOfaiOverlay('settings', id);
                else pushOfaiOverlay('settings', id, { claim: true, reconcile: false });
            }
        }
        if (!mobile) {
            cancelDetailAnim();
            detailLayer.style.transform = 'translate3d(100%,0,0)';
            detailLayerX = paneViewportW();
            detailLayer.classList.remove('is-open');
            finalizeCatState(id);
            if (id && paneOf[id]) {
                if (!built) ensureCards(paneOf[id]);
                paneOf[id].scrollTop = 0;
            }
            return;
        }
        if (id) {
            if (prev === id && modal.classList.contains('ofai-drill') && !opts.force) return;
            // 先量宽度/当前位置，再切 active 类和新页：避免切完 class 后读 clientWidth 强制同步布局整页。
            const w = paneViewportW();
            const from = prev && modal.classList.contains('ofai-drill') ? Math.max(0, currentDetailX()) : w;
            finalizeCatState(id, { applyPane: false });
            if (paneOf[id]) paneOf[id].scrollTop = 0;
            detailLayer.classList.add('is-loading');
            setDetailX(from, true, w);
            if (from < .5) { finalizeCatState(id); detailLayer.classList.remove('is-loading'); setDetailX(0, true, w); return; }
            animateDetailX(from, 0, SETTINGS_COVER_MS, () => {
                if (closing) return;
                finalizeCatState(id);
                detailLayer.classList.remove('is-loading');
            }, w);
            return;
        }
        // 回一级：底层列表本来就在下面，二级层连标题栏一起向右滑走，完全不推底层。
        if (!prev && !modal.classList.contains('ofai-drill')) {
            finalizeCatState(null);
            setDetailX(paneViewportW(), false);
            return;
        }
        const w = paneViewportW();
        const from = Math.max(0, Math.min(w, currentDetailX()));
        // 露出下面的一级列表时，先把旧分类的选中态摘掉；detail 标题等滑出完再切。
        for (const meta of catMeta.values()) { meta.item.classList.remove('active'); meta.item.setAttribute('aria-current', 'false'); }
        if (reducedMotionNow()) { finalizeCatState(null); detailLayer.classList.remove('is-loading'); setDetailX(w, false); return; }
        animateDetailX(from, w, Math.max(160, Math.round(SETTINGS_COVER_MS * Math.max(.35, (w - from) / w))), () => { finalizeCatState(null); detailLayer.classList.remove('is-loading'); }, w);
    };
    // 左上角返回：二级页回一级；一级页直接向右滑出退出设置（和边缘右滑、右上角关闭同一套动效）。
    backBtn.onclick = () => {
        if (mqMobile.matches && !activeCat) closeModal();
        else goCat(null);
    };
    detailBackBtn.onclick = () => goCat(null);
    detailCloseBtn.onclick = () => closeModal();

    CATS.forEach((c) => {
        const pane = document.createElement('div');
        pane.className = 'ofai-setting-pane';
        pane.dataset.cat = c.id;
        panes.appendChild(pane);
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'ofai-settings-nav-item';
        item.dataset.cat = c.id;
        item.innerHTML = '<span class="ofai-settings-nav-icon">' + iconSvg(c.icon, 16) + '</span>'
            + '<span class="ofai-settings-nav-text">'
            + '<span class="ofai-settings-nav-title">' + c.title + '</span>'
            + '<span class="ofai-settings-nav-desc">' + c.desc + '</span>'
            + '</span>'
            + '<span class="ofai-settings-nav-chev">' + iconSvg('chevron-right', 14) + '</span>';
        item.onclick = () => goCat(c.id);
        nav.appendChild(item);
        paneOf[c.id] = pane;
        catMeta.set(c.id, { ...c, item, pane });
    });

    const mqMobile = window.matchMedia('(max-width: 720px)');

    // 桌面：标题永远是「设置」。手机：一级页也是「设置」，进了二级页才换成分类名
    // （手机上左栏收起来了，标题是唯一能说明"我现在在哪一层"的地方）。
    const applyTitle = () => {
        const drill = !!activeCat;
        const cat = drill ? (catMeta.get(activeCat)?.title || '设置') : '设置';
        if (mqMobile.matches) {
            titleMain.textContent = '设置';          // 一级页标题留在底层，始终是「设置」
            detailTitleMain.textContent = cat;      // 二级页整层（含标题栏）从右覆盖/滑出
            backBtn.setAttribute('aria-label', drill ? '返回上一级' : '退出设置');
            detailBackBtn.setAttribute('aria-label', '返回上一级');
        } else {
            titleMain.textContent = cat;
            backBtn.setAttribute('aria-label', '返回设置列表');
        }
    };
    const layoutMobileLayers = () => {
        if (mqMobile.matches) {
            if (panes.parentNode !== detailLayer) detailLayer.appendChild(panes);
            if (detailLayer.parentNode !== panel) panel.appendChild(detailLayer);
        } else {
            cancelDetailAnim();
            detailLayer.style.transform = '';
            detailLayer.classList.remove('is-open');
            if (panes.parentNode !== body) body.appendChild(panes);
        }
    };
    const syncFormFactor = () => {
        const mobile = mqMobile.matches;
        modal.classList.toggle('ofai-settings-mobile', mobile);
        layoutMobileLayers();
        if (!mobile) {
            // 桌面必须有选中的分类（左栏亮着、右边有内容）
            finalizeCatState(activeCat || 'general');
        } else {
            // 进入手机形态总是从一级列表开始；二级层在屏幕右侧待命。
            cancelDetailAnim();
            detailTitleMain.textContent = '设置';
            finalizeCatState(null);
            setDetailX(paneViewportW(), false);
        }
    };
    syncFormFactor();
    applyTitle();
    const onMqChange = () => {
        syncFormFactor(); applyTitle();
        if (!mqMobile.matches && isOfaiRouterStarted() && !isOfaiRouteApplying()) {
            const r = inspectOfaiRoute();
            if (r.hash.owned && r.hash.stack.some((e) => e.kind === 'settings' && e.value == null)) replaceOfaiOverlay('settings', 'general');
        }
    };
    mqMobile.addEventListener?.('change', onMqChange);

    const onKey = (e) => {
        if (e.key !== 'Escape') return;
        if (mqMobile.matches && activeCat) goCat(null);
        else closeModal();
    };
    document.addEventListener('keydown', onKey);
    const mo = new MutationObserver(() => {
        if (document.body.contains(modal)) return;
        document.removeEventListener('keydown', onKey);
        mqMobile.removeEventListener?.('change', onMqChange);
        mo.disconnect();
    });
    mo.observe(document.body, { childList: true });



    // 把一节里的"行"全部收进一张卡片：卡片 = 一组设置，行间细线，卡外只有标题和导语。
    // 幂等：重复调用只会把后来才插进来的行补进卡里（有些行是异步画出来的）。
    const ROWISH = ['ofai-setting-row', 'ofai-setting-sub', 'ofai-advanced', 'ofai-wsid', 'ofai-ra-cards', 'ofai-ra-area', 'ofai-ra-actions', 'ofai-ra-hint'];
    const isRowish = (el) => ROWISH.some((c) => el.classList.contains(c)) || el.tagName === 'TEXTAREA';
    function ensureCards(pane) {
        if (!pane) return;
        for (const section of pane.querySelectorAll(':scope > .ofai-setting-section')) {
            const head = section.querySelector(':scope > .ofai-setting-section-title');
            if (head && !head.dataset.ofaiHead) {
                head.dataset.ofaiHead = '1';
            }
            let card = section.querySelector(':scope > .ofai-setting-group-card');
            if (!card) {
                const first = [...section.children].find(isRowish);
                if (!first) continue;
                card = document.createElement('div');
                card.className = 'ofai-setting-group-card';
                section.appendChild(card);
            }
            for (const n of [...section.children]) {
                if (n === card || n.classList.contains('ofai-setting-section-title')) continue;
                if (isRowish(n)) card.appendChild(n);
            }
        }
    }

    modal.append(panel);
    panel.append(header, body);
    // 面板内的点击到此为止，不再往酒馆的 document / body 冒：
    // 那些监听器会读布局，把我们刚写进去的样式立刻结算一次（十几毫秒），
    // 全算在"点完多久有反应"里。冒泡停在这一层，面板自己的按钮照常触发。
    panel.addEventListener('click', (e) => { e.stopPropagation(); });
    document.body.appendChild(modal);

    /* ── 手机边缘返回手势（覆盖式跟手）────────────────────────────────────────
     * 整屏任意位置起手都行（和会话管理器抽屉的手势习惯一致），但必须单指、横向向右意图明显、
     * 且没有更高层弹窗；不是在找"边缘"，而是在看滑动方向/是否在操作内部横向控件。
     * 从纵向滚动区起手时由方向锁决定：上下滑仍是滚动，横向才进跟手；内部横向滚动容器、
     * 输入框、滑块、分段控件、文本选择一律不触发。这样滑设置里的东西不会误退出。
     * 根层：整块设置面板跟手向右，底下会话管理器不动；二级层：只移覆盖层，一级列表不动。
     */
    const SWIPE_LOCK_PX = 8;
    const SWIPE_COMMIT_RATIO = 0.32;
    const SWIPE_FLING_V = 0.35;
    const SWIPE_FLING_MIN_PX = 24;
    const swipeFindTouch = (list, id) => { for (const t of list || []) if (t.identifier === id) return t; return null; };
    const swipeBlockedTarget = (target) => {
        if (!(target instanceof Element)) return true;
        if (target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="slider"], .ofai-seg, [data-ofai-swipe-ignore], .ofai-no-swipe-back')) return true;
        for (let el = target; el && el !== modal; el = el.parentElement) {
            const cs = getComputedStyle(el);
            if ((cs.overflowX === 'auto' || cs.overflowX === 'scroll') && el.scrollWidth > el.clientWidth + 2) return true;
            if (cs.touchAction && /pan-x/.test(cs.touchAction)) return true;
        }
        return false;
    };
    const rootBackdropAlpha = () => modal.classList.contains('ofai-settings-over-manager') ? 0.28 : 0.70;
    const onSwipeStart = (e) => {
        if (!mqMobile.matches || closing || !e.touches || e.touches.length !== 1) return;
        if (detailAnim) return;
        if (document.querySelector('.ofai-settings-modal.ofai-settings-veil.on, #ofai-about-modal, .ofai-confirm-modal, .ofai-diff-modal, .ofai-script-dlg')) return;
        const t = e.touches[0];
        const detailOpen = !!activeCat && modal.classList.contains('ofai-drill');
        if (detailOpen ? currentDetailX() > .5 : currentPanelX() > .5) return;
        const blocked = swipeBlockedTarget(e.target);
        gesture = {
            id: t.identifier, sx: t.clientX, sy: t.clientY, x: 0, axis: '',
            // 内部控件上的触摸不进跟手，只守住浏览器的横向历史后退：横向右滑时 preventDefault，
            // 既不把页面划走，也不退出/返回；控件自己的点按、纵向滚动照常。
            mode: blocked ? 'guard' : (detailOpen ? 'detail' : 'root'),
            w: paneViewportW(), startedAt: performance.now(), samples: [{ x: t.clientX, at: performance.now() }],
        };
    };
    const swipeVelocity = (g) => {
        const s = g.samples;
        if (!s || s.length < 2) return 0;
        const last = s[s.length - 1];
        let first = s[0];
        for (let i = s.length - 2; i >= 0; i--) if (last.at - s[i].at <= 110) first = s[i]; else break;
        return Math.max(0, (last.x - first.x) / Math.max(1, last.at - first.at));
    };
    const onSwipeMove = (e) => {
        if (!gesture) return;
        if (!e.touches || e.touches.length !== 1) { gesture = null; return; }
        const t = swipeFindTouch(e.touches, gesture.id);
        if (!t) { gesture = null; return; }
        const g = gesture;
        const dx = t.clientX - g.sx, dy = t.clientY - g.sy;
        const now = performance.now();
        if (g.mode === 'guard') {
            if (!g.axis) {
                if (Math.max(Math.abs(dx), Math.abs(dy)) < SWIPE_LOCK_PX) return;
                if (dx > 0 && Math.abs(dy) <= Math.abs(dx) * .82) g.axis = 'guard';
                else { gesture = null; return; }
            }
            if (g.axis === 'guard' && e.cancelable) e.preventDefault();
            return;
        }
        if (!g.axis) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) < SWIPE_LOCK_PX) return;
            // 只有明显的横向向右意图才接管；纵向滚动/向左看内容不抢事件。
            if (dx <= 0 || Math.abs(dy) > Math.abs(dx) * .82) { gesture = null; return; }
            g.axis = 'x';
            if (g.mode === 'detail') {
                cancelDetailAnim();
                // 底层一级列表在拖动期间不保留旧的分类高亮，滑开时看到的是干净的一级页。
                for (const meta of catMeta.values()) { meta.item.classList.remove('active'); meta.item.setAttribute('aria-current', 'false'); }
                detailLayer.classList.add('is-open');
            }
            panel.style.willChange = 'transform';
        }
        if (g.axis !== 'x') return;
        if (e.cancelable) e.preventDefault();
        const x = Math.max(0, Math.min(g.w, dx));
        g.x = x;
        g.samples.push({ x: t.clientX, at: now });
        if (g.samples.length > 8) g.samples.shift();
        const progress = x / g.w;
        if (g.mode === 'detail') {
            detailLayer.style.transform = 'translate3d(' + x + 'px,0,0)';
            detailLayerX = x;
        } else {
            panel.style.transform = 'translate3d(' + x + 'px,0,0)';
            modal.style.backgroundColor = 'rgba(0,0,0,' + (rootBackdropAlpha() * (1 - progress)).toFixed(3) + ')';
        }
    };
    const finishSwipeDrag = (cancelled = false) => {
        const g = gesture; gesture = null;
        if (!g || g.axis !== 'x') return;
        const now = performance.now();
        const w = g.w, x = Math.max(0, Math.min(w, g.x));
        const v = cancelled ? 0 : swipeVelocity(g);
        const commit = !cancelled && (x / w >= SWIPE_COMMIT_RATIO || x >= 140 || (x >= SWIPE_FLING_MIN_PX && v >= SWIPE_FLING_V));
        // 只吞掉本次抬手紧跟的合成 click（同一事件回合），不能把用户下一次有意点按也吞掉。
        suppressClickUntil = now + 80;
        if (g.mode === 'detail') {
            if (commit) {
                const dur = Math.max(150, Math.min(300, Math.round((w - x) / Math.max(v, .75))));
                animateDetailX(x, w, dur, () => finalizeCatState(null));
            } else {
                const dur = Math.max(120, Math.min(260, Math.round(x / Math.max(v, .55))));
                animateDetailX(x, 0, dur, () => { if (activeCat) { finalizeCatState(activeCat); setDetailX(0, true); } });
            }
            return;
        }
        // 根层：要么整块滑走露出管理器/聊天，要么弹回原位。
        const dur = Math.max(150, Math.min(320, Math.round((commit ? (w - x) : x) / Math.max(v, .8))));
        if (commit) {
            closing = true;
            const bgNow = getComputedStyle(modal).backgroundColor || 'rgba(0,0,0,' + rootBackdropAlpha() + ')';
            try {
                panel.animate([{ transform: 'translate3d(' + x + 'px,0,0)' }, { transform: 'translate3d(' + w + 'px,0,0)' }], { duration: dur, easing: 'cubic-bezier(0.32,0.72,0,1)', fill: 'forwards' });
                modal.animate([{ backgroundColor: bgNow }, { backgroundColor: 'rgba(0,0,0,0)' }], { duration: dur, easing: 'ease-out', fill: 'forwards' });
            } catch { disposeModal(); return; }
            setTimeout(disposeModal, dur + 40);
        } else {
            const bgNow = getComputedStyle(modal).backgroundColor;
            const base = rootBackdropAlpha();
            const anim = panel.animate([{ transform: 'translate3d(' + x + 'px,0,0)' }, { transform: 'translate3d(0px,0,0)' }], { duration: dur, easing: 'cubic-bezier(0.32,0.72,0,1)' });
            try { modal.animate([{ backgroundColor: bgNow }, { backgroundColor: 'rgba(0,0,0,' + base + ')' }], { duration: dur, easing: 'ease-out' }); } catch { /* */ }
            const done = () => { panel.style.transform = ''; panel.style.willChange = ''; modal.style.backgroundColor = ''; };
            anim.onfinish = done; anim.oncancel = done;
        }
    };
    const onSwipeEnd = (e) => {
        if (!gesture) return;
        if (e.touches && e.touches.length) return; // 还有别的手指按着：等全部松开
        finishSwipeDrag(false);
    };
    const onSwipeCancel = () => { if (gesture && gesture.axis === 'x') finishSwipeDrag(true); else gesture = null; };
    modal.addEventListener('touchstart', onSwipeStart, { passive: true, capture: true });
    modal.addEventListener('touchmove', onSwipeMove, { passive: false, capture: true });
    modal.addEventListener('touchend', onSwipeEnd, { passive: true, capture: true });
    modal.addEventListener('touchcancel', onSwipeCancel, { passive: true, capture: true });
    modal.addEventListener('click', (e) => {
        if (performance.now() < suppressClickUntil) { e.preventDefault(); e.stopPropagation(); }
    }, true);
    // 按压反馈交给原生 :active（浏览器在触点落下时直接进入激活态，不需要 JS 改 class 触发整棵重算）；
    // 跳转/开关仍在 click 提交，从列表行起手纵向滚动不会误进二级页。

    /* ── 什么时候把面板放出来 ───────────────────────────────────────────────
       面板一挂上去就藏起来，两个条件都满足了才放，缺一个都不放：

       1) 这一版 DOM 建完了：各节的行齐了、卡片收成组了、位置也钉过了。
          以前是建的过程中就能看见 —— 中途只要有一处让出主线程（等接口、等懒加载），
          浏览器就在那儿画一帧「行有了、卡片还没有」的半成品，用户看到的就是那一下闪。

       2) 样式表里卡片那条规则已经在了。这条是给**冷缓存**兜底的：这个文件一百多 KB，
          刷新后马上点设置时它可能还在下载 —— 那一帧左栏和开关已经有样子了，卡片的底色
          和圆角还没到，露出来就是「满屏没有卡片」。等 DOM 建完不够，得等样式真的到了。

       藏用的是**内联 visibility**，不是 CSS 类：要等的恰恰是「样式表还没到」这种情况，
       那时候 CSS 类自己也不生效，用类藏等于没藏（实测过）。

       上限：等样式最多 0.6 秒；建的过程中抛错则由 0.5 秒的看门狗放行。
       原则是宁可给一个建歪了但看得见、关得掉的面板，也不给一个「点了设置什么都没发生」。 */
    let built = false;
    let revealed = false;
    const reveal = () => {
        if (revealed) return;
        revealed = true;
        modal.classList.remove('ofai-building');
        modal.style.visibility = '';
        // 真面板出来了就把壳子撤掉（壳子在它上面，多留一帧会挡着看不见）
        hideSettingsVeil();
        try { pinModalToVisualViewport(modal); } catch { /* 钉不上也让它先能看 */ }
    };
    // 卡片那条规则到了没有？两件事都要查：
    //   · 我们那张样式表的 <link> 在、但 sheet 还是 null：说明还在下载（冷缓存就是这种）→ 不算就绪；
    //   · sheet 有了，但里面还没扫到卡片那条规则：说明浏览器只认了前半段 → 也不算就绪。
    // 找不到那张 <link>（以后换成内联注入、或被 CSP 挡了）：按「到了」处理，不能因为拿不到样式表就把面板锁死。
    const cardRuleReady = () => {
        const link = [...document.querySelectorAll('link[rel=stylesheet]')]
            .find((l) => /(?:outfield-ai|jiubao-ai)\/ui\/styles\.css/.test(l.getAttribute('href') || ''));
        if (link && !link.sheet) return false;
        let seenSheet = false;
        for (const sheet of document.styleSheets) {
            let rules = null;
            try { rules = sheet.cssRules; } catch { continue; }
            if (!rules) continue;
            seenSheet = true;
            for (const r of rules) {
                if (/ofai-setting-group-card/.test(r.cssText || '')) return true;
            }
        }
        return !seenSheet;
    };
    // 最多藏这么久：0.6 秒。再多就是「点了设置没反应」了 —— 宁可给它一个样式没到齐的面板，
    // 也不给一个空屏。（这段等待只在刷新后马上点开、样式表还在下载时才会真正用上。）
    const waitStart = performance.now();
    const tick = () => {
        if (revealed) return;
        if (built && cardRuleReady()) { reveal(); return; }
        if (performance.now() - waitStart > 600) { reveal(); return; }
        requestAnimationFrame(tick);
    };
    // 看门狗：建完的标志是 built。到这会儿 built 还是 false，只可能是一种情况 ——
    // 建的过程中抛错了（JS 单线程，这个定时器只会在建的那段同步代码让出之后才跑）。
    // 那就把半成品放出来让人能看见、能关掉重开；**不要**在没有抛错的时候抢跑，
    // 否则冷缓存第一次打开又会先露出一个样式没到齐的面板。
    setTimeout(() => { if (!built) reveal(); }, 500);

    goCat(mqMobile.matches ? null : 'general');

    // 各分类的容器。下面所有设置段都往对应的 pane 里塞，不再是同一条长滚动。
    const general = document.createElement('div');
    general.className = 'ofai-setting-section';
    general.innerHTML = '<div class="ofai-setting-section-title">外观与发送</div>';
    paneOf.general.appendChild(general);

    // 「上下文」页按压缩的完整流程排：先看自动摘要与预算 → 可手动压一次 → 旧的工具明细瘦身 → 再看发送范围。
    const compactSection = document.createElement('div');
    compactSection.className = 'ofai-setting-section';
    compactSection.innerHTML = '<div class="ofai-setting-section-title">上下文压缩</div>';
    paneOf.context.appendChild(compactSection);

    const ctxSection = document.createElement('div');
    ctxSection.className = 'ofai-setting-section';
    ctxSection.innerHTML = '<div class="ofai-setting-section-title">发送范围</div>';
    paneOf.context.appendChild(ctxSection);

    const modelSection = document.createElement('div');
    modelSection.className = 'ofai-setting-section';
    modelSection.innerHTML = '<div class="ofai-setting-section-title">接口与预设</div>';
    paneOf.model.appendChild(modelSection);

    // 数字输入统一夹住范围：input 的 min/max 只是浏览器提示，手打 999 照样能进去
    const clampInt = (v, lo, hi, dflt) => {
        const n = parseInt(v, 10);
        if (!Number.isFinite(n)) return dflt;
        return Math.min(hi, Math.max(lo, n));
    };

    // parent 可选：默认还是塞进「通用设置」，传了就塞到指定容器里。
    // （默认参数保证既有调用一行都不用改。）
    const addToggle = (label, desc, key, extra, parent) => {
        const row = document.createElement('div');
        row.className = 'ofai-setting-row';
        row.innerHTML = desc
            ? '<div><div class="ofai-setting-label">' + label + '</div><div class="ofai-setting-desc">' + desc + '</div></div>'
            : '<div class="ofai-setting-label">' + label + '</div>';
        const tog = toggleEl(!!OFAI.settings[key]);
        tog.onclick = () => {
            tog.classList.toggle('active');
            OFAI.settings[key] = tog.classList.contains('active');
            saveSettings();
            extra?.();
        };
        row.appendChild(tog);
        (parent || general).appendChild(row);
        return row;
    };
    // ── 主题：三档滑块（浅色 / 深色 / 跟随系统）──────────────────────────────
    // 为什么不再用开关：开关只能表达"开/关"，而用户真正想要的三件事里有一件是
    // "跟电脑走" —— 那不是"关"的一种，是一个独立选项。滑块（分段控件）能让三个
    // 选项**同时可见**，用户不用先猜"关掉会怎样"。
    const themeRow = document.createElement('div');
    themeRow.className = 'ofai-setting-row';
    themeRow.innerHTML = '<div><div class="ofai-setting-label">主题</div></div>';
    const themeSeg = document.createElement('div');
    themeSeg.className = 'ofai-seg';
    themeSeg.setAttribute('role', 'radiogroup');
    themeSeg.setAttribute('aria-label', '主题');
    const THEME_OPTS = [['light', '浅色'], ['dark', '深色'], ['system', '跟随系统']];
    const themeBtns = THEME_OPTS.map(([value, label]) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'ofai-seg-btn';
        b.dataset.value = value;
        b.setAttribute('role', 'radio');
        b.textContent = label;
        b.onclick = () => {
            OFAI.settings.themeMode = value;
            // 老字段跟着写：别处（以及旧版本读回来的数据）还按它判断深浅，
            // 不同步的话"选了跟随系统但别处以为还是浅色"，两处口径就分家了。
            const dark = value === 'dark'
                || (value === 'system' && (() => { try { return matchMedia('(prefers-color-scheme: dark)').matches; } catch { return false; } })());
            OFAI.settings.darkMode = dark;
            applyDarkMode();
            syncThemeSeg();
            saveSettings();
        };
        themeSeg.appendChild(b);
        return b;
    });
    const syncThemeSeg = () => {
        const mode = currentThemeMode();
        const idx = Math.max(0, THEME_OPTS.findIndex(([v]) => v === mode));
        themeSeg.style.setProperty('--ofai-seg-i', String(idx));
        themeBtns.forEach((b, i) => {
            b.classList.toggle('is-on', i === idx);
            b.setAttribute('aria-checked', i === idx ? 'true' : 'false');
            b.tabIndex = i === idx ? 0 : -1;
        });
    };
    syncThemeSeg();
    themeRow.appendChild(themeSeg);
    general.appendChild(themeRow);
    addToggle('流式传输', '', 'streaming');
    // AI 停止时的提示音：开关常显；试听按钮就在同一行，关着也能先听再决定。
    // 音色与调度统一在 ui/sound.js（两枚实时合成正弦波，无外部音频素材）。
    const soundRow = addToggle('AI 停止时提示音',
        'AI 完成或结束任务、向你提问、停下等你确认写入时，播放两声轻柔提示音。每次会先预热音频输出约 0.8 秒，避免蓝牙耳机冷启动吞掉开头；关掉后这些提示静音，仍可点「试听」。',
        'completionSoundEnabled',
        () => {
            if (!OFAI.settings.completionSoundEnabled) {
                void import('./sound.js').then((m) => m.stopNotificationSound()).catch(() => {});
            }
        });
    soundRow.classList.add('ofai-sound-setting');
    const soundActions = document.createElement('div');
    soundActions.className = 'ofai-sound-actions';
    const soundPreview = document.createElement('button');
    soundPreview.type = 'button';
    soundPreview.className = 'ofai-sound-preview';
    soundPreview.textContent = '试听';
    soundPreview.title = '试听 AI 停止工作时的提示音';
    soundPreview.setAttribute('aria-label', '试听 AI 提示音');
    let soundPreviewTimer = 0;
    soundPreview.onclick = async () => {
        try {
            const m = await import('./sound.js');
            const played = await m.previewNotificationSound();
            if (!played) return;
            if (soundPreviewTimer) clearTimeout(soundPreviewTimer);
            soundPreview.dataset.playing = '1';
            soundPreviewTimer = setTimeout(() => {
                soundPreviewTimer = 0;
                delete soundPreview.dataset.playing;
            }, Number(m.PREVIEW_FEEDBACK_MS) || 1600);
        } catch { /* 环境没有 Web Audio 时静默，不挡住设置页 */ }
    };
    const soundToggle = soundRow.querySelector('.ofai-setting-toggle');
    soundActions.appendChild(soundPreview);
    if (soundToggle) soundActions.appendChild(soundToggle);
    soundRow.appendChild(soundActions);
    addToggle('两台设备同时发送时只让先到的发',
        '两端同发只放行先到的一台，另一台保留输入、不会重复生成；约多等 0.7 秒，仅多端同步时生效。',
        'claimLeaseV2');

    const depthRow = document.createElement('div');
    depthRow.className = 'ofai-setting-row';
    depthRow.innerHTML = '<div><div class="ofai-setting-label">发送最近几轮对话</div></div>';
    const depthInput = document.createElement('input');
    depthInput.className = 'ofai-setting-input';
    depthInput.type = 'number';
    depthInput.min = '0';
    depthInput.max = '200';
    depthInput.value = Math.max(0, parseInt(OFAI.settings.historyDepth, 10) || 0);
    depthInput.onchange = () => {
        const v = clampInt(depthInput.value, 0, 200, 0);
        depthInput.value = v;
        OFAI.settings.historyDepth = v;
        saveSettings();
    };
    const depthField = document.createElement('div');
    depthField.className = 'ofai-inline-field';
    const depthUnit = document.createElement('span');
    depthUnit.className = 'ofai-inline-hint';
    depthUnit.textContent = '轮 · 0 = 全部';
    depthField.append(depthInput, depthUnit);
    depthRow.appendChild(depthField);
    ctxSection.appendChild(depthRow);

    // ── 上下文瘦身（默认全关）──────────────────────────────────────────────
    // 实测背景：一条真实长会话（128 条消息 / 763 个工具块）发出去 86 万 token，
    // 上限 20 万，超 4 倍。构成里**工具过程占 62%**（结果 48% + 调用参数 14%），
    // 而用户消息只占 0.05% —— 能省的只有工具过程。
    // 但"省多少、要不要省"是用户的取舍（剪掉的细节 AI 就得重新读一次现场），
    // 所以默认关闭，由用户自己开。
    const trimBox = document.createElement('div');
    trimBox.className = 'ofai-setting-row ofai-quiet-inline-group';
    // 块级而不是 column flex：flex 的子项会按内容最小高度计算，子组（.ofai-setting-sub）
    // 在它里面高度会塌掉，左边那条竖线只剩一截，子行的分隔线还会被拉成横贯全宽。
    trimBox.style.display = 'block';
    trimBox.innerHTML = '<div><div class="ofai-setting-label">压缩较早的对话</div>'
        + '<div class="ofai-setting-desc">'
        + '开启后，较早的对话只发送结论，不再重复发送工具明细。长对话更省、更稳。默认关闭。</div></div>';
    compactSection.appendChild(trimBox);

    // 开关放最上面：先决定要不要用，再谈参数
    addToggle('启用压缩', '较早的工具明细改发概览，省上下文但缓存易失效；每 X 轮检查可减少改写，调大更占上下文。', 'ctxTrimToolResults', null, trimBox);

    // 代价常显，但只留两枚可扫读的语义标签：风险一句、缓解办法一句。原理和取舍收进本行的 ⓘ。
    // 用户讨厌默认满屏说明；警示色 + 图标先告诉“有代价”，方向箭头/数字再告诉“谁能缓解”。
    const cadenceInitial = clampInt(OFAI.settings.ctxTrimEveryTurns, 1, 100, 5);
    const cacheWarn = document.createElement('div');
    cacheWarn.className = 'ofai-cache-warning';
    cacheWarn.setAttribute('role', 'note');
    cacheWarn.innerHTML = '<span class="ofai-notice-ico" aria-hidden="true">' + iconSvg('alert-triangle', 15) + '</span>'
        + '<div class="ofai-cache-line">'
        + '<span class="ofai-cache-risk">开启后缓存命中率大幅下降</span>'
        + '<span class="ofai-quiet-tag ofai-quiet-tag-ok ofai-cache-relief">' + iconSvg('shield', 11)
        + '<span>每 <b>' + cadenceInitial + '</b> 轮检查可减缓</span></span>'
        + '</div>';
    trimBox.appendChild(cacheWarn);

    const trimHint = document.createElement('div');
    trimHint.className = 'ofai-setting-desc';
    trimHint.style.margin = '6px 0';
    trimHint.textContent = '仅在上方开关开启后生效。';
    trimBox.appendChild(trimHint);

    // 这几个数字只在上面那个开关打开后才有意义 —— 收进子组，父项一关就看得出来它们从属谁。
    const trimSub = document.createElement('div');
    trimSub.className = 'ofai-setting-sub';
    trimBox.appendChild(trimSub);

    const mkNum = (label, key, lo, hi, dflt, unit, note) => {
        const row = document.createElement('div');
        row.className = 'ofai-setting-row';
        row.innerHTML = '<div><div class="ofai-setting-label">' + label + '</div>'
            + (note ? '<div class="ofai-setting-desc">' + note + '</div>' : '') + '</div>';
        const inp = document.createElement('input');
        inp.className = 'ofai-setting-input';
        inp.type = 'number';
        inp.min = String(lo);
        inp.max = String(hi);
        inp.style.maxWidth = '110px';
        inp.value = clampInt(OFAI.settings[key], lo, hi, dflt);
        inp.onchange = () => {
            const v = clampInt(inp.value, lo, hi, dflt);
            inp.value = v;
            OFAI.settings[key] = v;
            saveSettings();
        };
        row.appendChild(inp);
        if (unit) {
            const u = document.createElement('span');
            u.className = 'ofai-unit';
            u.style.marginLeft = '6px';
            u.textContent = unit;
            row.appendChild(u);
        }
        trimSub.appendChild(row);
        return inp;
    };
    // 最近几轮保留完整过程：AI 刚读到的东西原样留着，省得它回头重读一遍。
    // 0 = 所有已完成的回合都压成一行（最省），只留正在跑的这一轮完整。
    mkNum('保留完整过程的轮数', 'ctxTrimKeepTurns', 0, 200, 2, '', '最近这些轮保留原文，更早的压成概览；0 = 全部压缩。');

    // 每 X 轮才检查一次。数字嵌在句子里，实际显示「每 5 轮触发一次检查」，比孤立字段好懂。
    const cadenceRow = document.createElement('div');
    cadenceRow.className = 'ofai-setting-row';
    const cadenceLine = document.createElement('div');
    cadenceLine.className = 'ofai-setting-label';
    cadenceLine.style.cssText = 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;flex:1 1 auto';
    cadenceLine.dataset.ofaiAlias = '每X轮触发一次 每 X 轮触发一次检查 每几轮触发一次检查';
    const cadenceBefore = document.createElement('span');
    cadenceBefore.textContent = '每';
    const cadenceInput = document.createElement('input');
    cadenceInput.className = 'ofai-setting-input';
    cadenceInput.type = 'number';
    cadenceInput.min = '1';
    cadenceInput.max = '100';
    cadenceInput.step = '1';
    cadenceInput.style.cssText = 'width:68px;max-width:76px;text-align:center';
    cadenceInput.value = cadenceInitial;
    cadenceInput.setAttribute('aria-label', '每几轮触发一次压缩检查');
    cadenceInput.onchange = () => {
        const v = clampInt(cadenceInput.value, 1, 100, 5);
        cadenceInput.value = v;
        OFAI.settings.ctxTrimEveryTurns = v;
        const shownX = cacheWarn.querySelector('.ofai-cache-relief b');
        if (shownX) shownX.textContent = String(v);
        saveSettings();
    };
    const cadenceAfter = document.createElement('span');
    cadenceAfter.textContent = '轮触发一次检查';
    cadenceLine.append(cadenceBefore, cadenceInput, cadenceAfter);
    cadenceRow.appendChild(cadenceLine);
    trimSub.appendChild(cadenceRow);


    // ── 主内容区分节 ────────────────────────────────────────────────────────
    // 以前九行全挂在「外观与发送」一个标题下：用户既分不清「自动应用写入」是标题
    // 还是开关，也看不出下面六项是它的子项（只靠 12px 缩进，等于没提示）。
    // 现在按"改的是什么"拆成 3 节，子项进 .ofai-setting-sub（见 settings-nesting-standards.md）。
    const secTools = document.createElement('div');
    secTools.className = 'ofai-setting-section';
    secTools.innerHTML = '<div class="ofai-setting-section-title">工具调用</div>';
    paneOf.general.appendChild(secTools);
    addToggle('以纯文本调用工具', '模型不支持原生工具调用时打开；支持的模型开着只会更差。', 'usePlainTextFuncCall', null, secTools);
    addToggle('图片只发路径', '仅发送图片的文件路径，不发送图片内容。适用于不支持图片输入的模型。', 'imageSendPathOnly', null, secTools);
    // ── 世界书写完之后的收尾（从「上下文」挪到「通用 → 工具调用」）────────────
    // 实测：这台机器上酒馆的 /api/settings/get 是 52–82 MB / 13–153 秒，
    // 而平台那个"刷新世界书书单"的函数内部就是拉它。所以这事不能偷偷做，得给用户开关。
    // 它管的是 AI 调工具改完世界书后的收尾，不是上下文压缩，放这里跟工具行为一起。
    addToggle('世界书增删后自动刷新列表', '', 'refreshWorldInfoListAfterChange', null, secTools);

    // 请求检查器面板：**不在设置里露出**。Luker 自己的检查器比这个面板全（过滤、实时追加、中断、
    // 图片预览、解析诊断），再摆一个入口只会让人以为这是两套东西。面板代码留着，控制台
    // OutfieldAI.inspector.open() 还能开；AI 那边读的是 inspector/ 这棵只读资料树，跟面板无关。
    // 想恢复设置入口，把下面这块接回 secTools 就行。
    // const riRow = document.createElement('div');
    // riRow.className = 'ofai-setting-row';
    // ...

    /* ── 性能（手机端）─────────────────────────────────────────────────────
     *
     * 这一段是给**手机**用的：手机上浏览器给一个标签页的堆比电脑小得多，
     * 插件里那些"为了快"的后台活（预热会话清单、批量补正文、清理副本、预上传）
     * 在手机上就是"加载完就崩"的来源。所以这里给出**能点的**开关，
     * 而不是让用户去控制台敲命令 —— 手机上没有控制台。
     */
    const secPerf = document.createElement('div');
    secPerf.className = 'ofai-setting-section';
    secPerf.innerHTML = '<div class="ofai-setting-section-title">性能（手机端）</div>';
    paneOf.general.appendChild(secPerf);

    // ① 低内存设备模式：三档（自动 / 强制开 / 关闭）
    const lmRow = document.createElement('div');
    lmRow.className = 'ofai-setting-row';
    lmRow.innerHTML = '<div><div class="ofai-setting-label">低内存设备模式</div>'
        + '<div class="ofai-setting-desc">自动：按设备内存决定，手机通常开启。强制开：进一步减少后台工作，加载崩溃时选它。</div></div>';
    const lmSeg = document.createElement('div');
    lmSeg.className = 'ofai-seg';
    lmSeg.setAttribute('role', 'radiogroup');
    lmSeg.setAttribute('aria-label', '低内存设备模式');
    const LM_OPTS = [['auto', '自动'], ['on', '强制开'], ['off', '关闭']];
    const lmBtns = LM_OPTS.map(([value, label], i) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'ofai-seg-btn';
        b.dataset.value = value;
        b.setAttribute('role', 'radio');
        b.textContent = label;
        b.onclick = () => {
            const v = value === 'auto' ? 'auto' : (value === 'on');
            setLowMemoryMode(v);
            syncLmSeg();
        };
        lmSeg.appendChild(b);
        return b;
    });
    const syncLmSeg = () => {
        let cur = 'auto';
        try {
            const v = localStorage.getItem('ofai_low_memory');
            cur = v === '1' ? 'on' : (v === '0' ? 'off' : 'auto');
        } catch { cur = 'auto'; }
        const idx = Math.max(0, LM_OPTS.findIndex(([v]) => v === cur));
        lmSeg.style.setProperty('--ofai-seg-i', String(idx));
        lmBtns.forEach((b, i) => {
            b.classList.toggle('is-on', i === idx);
            b.setAttribute('aria-checked', i === idx ? 'true' : 'false');
            b.tabIndex = i === idx ? 0 : -1;
        });
    };
    syncLmSeg();
    lmRow.appendChild(lmSeg);
    secPerf.appendChild(lmRow);

    // ② 极简启动：跳过预热/清理/实时镜像/上传。
    // 三档而不是开关：手机上"连续崩两次自动降级"是常态，用户需要一个明确回到「自动」的档位。
    const sbRow = document.createElement('div');
    sbRow.className = 'ofai-setting-row';
    sbRow.innerHTML = '<div><div class="ofai-setting-label">极简启动</div>'
        + '<div class="ofai-setting-desc">强制开：跳过预热、清理、镜像和自动上传。自动：连续两次加载失败才降级。</div></div>';
    const sbSeg = document.createElement('div');
    sbSeg.className = 'ofai-seg';
    sbSeg.setAttribute('role', 'radiogroup');
    sbSeg.setAttribute('aria-label', '极简启动');
    const SB_OPTS = [['auto', '自动'], ['on', '强制开'], ['off', '关闭']];
    const sbBtns = SB_OPTS.map(([value, label]) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'ofai-seg-btn';
        b.dataset.value = value;
        b.setAttribute('role', 'radio');
        b.textContent = label;
        b.onclick = () => {
            setSafeBootMode(value === 'auto' ? 'auto' : (value === 'on'));
            syncSbSeg();
            try { toast('下次刷新生效'); } catch { /* 提示不上不影响保存 */ }
        };
        sbSeg.appendChild(b);
        return b;
    });
    const syncSbSeg = () => {
        let cur = 'auto';
        try {
            const v = localStorage.getItem('ofai_safe_boot');
            cur = v === '1' ? 'on' : (v === '0' ? 'off' : 'auto');
        } catch { cur = 'auto'; }
        const idx = Math.max(0, SB_OPTS.findIndex(([v]) => v === cur));
        sbSeg.style.setProperty('--ofai-seg-i', String(idx));
        sbBtns.forEach((b, i) => {
            b.classList.toggle('is-on', i === idx);
            b.setAttribute('aria-checked', i === idx ? 'true' : 'false');
            b.tabIndex = i === idx ? 0 : -1;
        });
    };
    syncSbSeg();
    sbRow.appendChild(sbSeg);
    secPerf.appendChild(sbRow);

    // ── 会话命名 ────────────────────────────────────────────────────────────
    // 照 DeepSeek harness 的做法（见 conv-title.js）：第一次给某条会话发消息时，
    // 先拿这句话的开头顶成名字（不用模型，立刻就有），再让模型改成一个短标题。
    // **默认关**：它每条新会话会多一次小模型调用，值不值由用户决定。
    const secNaming = document.createElement('div');
    secNaming.className = 'ofai-setting-section';
    secNaming.innerHTML = '<div class="ofai-setting-section-title">会话命名</div>';
    paneOf.general.appendChild(secNaming);
    addToggle(
        '自动命名会话',
        '',
        'autoConvTitle',
        null,
        secNaming,
    );

    // 这里原本有「子 agent 交活后自动回一轮」的开关，已删除。
    // 与 DeepSeek harness 对齐后，"子 agent 交活 → 完成通知塞回这段对话 → 主对话继续"是恒定流程；
    // 没有可选项就不该摆一个开关（摆着只会让人以为它可选，关了还得解释为什么结果还在）。

    // 「自动应用改动」归「权限」页（原来是「通用」页）。理由见 CATS 里 perm 那行注释：
    // 它回答的是"AI 能不能自作主张写入"，属于权限问题，不是外观/发送问题。
    const secAuto = document.createElement('div');
    secAuto.className = 'ofai-setting-section';
    // 大标题已经说了这一节是什么，就不用再放一个同名父行；六项直接进卡片。
    secAuto.innerHTML = '<div class="ofai-setting-section-title">自动应用改动</div>'
        + '<div class="ofai-setting-desc ofai-keep-desc">开启的区域自动写入；关闭的区域每次先让你确认。</div>';
    paneOf.perm.appendChild(secAuto);
    const autoSub = secAuto;
    const regions = normalizeAutoApplyRegions(OFAI.settings.autoApplyRegions);
    OFAI.settings.autoApplyRegions = regions;
    AUTO_APPLY_REGION_META.forEach((meta) => {
        const row = document.createElement('div');
        row.className = 'ofai-setting-row ofai-autoregion-row';
        // 每个区域配一句人话小标签：直接贴在名称下面，不做成点了 ⓘ 才弹的盒子。
        // 不再用 .ofai-setting-desc，避免 quietify 把这些“范围释义”误当成长篇补充说明。
        row.innerHTML = '<div class="ofai-autoregion-copy"><div class="ofai-setting-label">' + meta.label + '</div>'
            + '<div class="ofai-autoregion-sub">' + meta.desc + '</div></div>';
        const tog = toggleEl(!!regions[meta.key]);
        tog.onclick = () => {
            tog.classList.toggle('active');
            const next = normalizeAutoApplyRegions(OFAI.settings.autoApplyRegions);
            next[meta.key] = tog.classList.contains('active');
            OFAI.settings.autoApplyRegions = next;
            saveSettings();
        };
        row.appendChild(tog);
        autoSub.appendChild(row);
    });

    const secAgents = document.createElement('div');
    secAgents.className = 'ofai-setting-section';
    secAgents.innerHTML = '<div class="ofai-setting-section-title">子 Agent 调度</div>';
    paneOf.general.appendChild(secAgents);
    const concRow = document.createElement('div');
    concRow.className = 'ofai-setting-row';
    concRow.innerHTML = '<div><div class="ofai-setting-label">同时运行的子 Agent 上限</div></div>';
    const concInput = document.createElement('input');
    concInput.className = 'ofai-setting-input';
    concInput.type = 'number';
    concInput.min = '0';
    concInput.max = '8';
    concInput.value = clampInt(OFAI.settings.maxConcurrentWorkers, 0, 8, 4);
    concInput.onchange = () => {
        // 0 = 不限制。以前这里 lo = 1，用户填 0 会被夹成 1 —— 那是最严的限制，正好反了。
        const v = clampInt(concInput.value, 0, 8, 4);
        concInput.value = v;
        OFAI.settings.maxConcurrentWorkers = v;
        saveSettings();
    };
    const concField = document.createElement('div');
    concField.className = 'ofai-inline-field';
    const concUnit = document.createElement('span');
    concUnit.className = 'ofai-inline-hint';
    concUnit.textContent = '0 = 不限';
    concField.append(concInput, concUnit);
    concRow.appendChild(concField);
    secAgents.appendChild(concRow);

    const dispRow = document.createElement('div');
    dispRow.className = 'ofai-setting-row';
    dispRow.innerHTML = '<div><div class="ofai-setting-label">每轮派遣次数上限</div></div>';
    const dispInput = document.createElement('input');
    dispInput.className = 'ofai-setting-input';
    dispInput.type = 'number';
    dispInput.min = '0';
    dispInput.max = '8';
    dispInput.value = clampInt(OFAI.settings.maxDispatchPerTurn, 0, 8, 8);
    dispInput.onchange = () => {
        const v = clampInt(dispInput.value, 0, 8, 8);
        dispInput.value = v;
        OFAI.settings.maxDispatchPerTurn = v;
        saveSettings();
    };
    const dispField = document.createElement('div');
    dispField.className = 'ofai-inline-field';
    const dispUnit = document.createElement('span');
    dispUnit.className = 'ofai-inline-hint';
    dispUnit.textContent = '0 = 不限';
    dispField.append(dispInput, dispUnit);
    dispRow.appendChild(dispField);
    secAgents.appendChild(dispRow);

    function fillPresetSelect(sel, options, current, fallbackValue) {
        const cur = current == null ? '' : String(current);
        const seen = new Set();
        options.forEach((opt) => {
            const val = opt.value == null ? '' : String(opt.value);
            if (seen.has(val)) return;
            seen.add(val);
            const el = document.createElement('option');
            el.value = val;
            el.textContent = opt.label || val || '（默认）';
            sel.appendChild(el);
        });
        if (cur && !seen.has(cur)) {
            const extra = document.createElement('option');
            extra.value = cur;
            extra.textContent = cur;
            sel.appendChild(extra);
        }
        sel.value = seen.has(cur) || cur ? cur : (fallbackValue || '');
        if (sel.selectedIndex < 0) sel.value = fallbackValue || '';
    }

    const beforeMain = OFAI.settings.mainApiPreset;
    const beforeWorker = OFAI.settings.workerLlmPreset;
    migrateStoredPresetSettings(OFAI.settings);
    if (OFAI.settings.mainApiPreset !== beforeMain || OFAI.settings.workerLlmPreset !== beforeWorker) {
        saveSettings();
    }

    const mainPresetRow = document.createElement('div');
    mainPresetRow.className = 'ofai-setting-row';
    // 这一项以前叫「主对话接口」，被理解成"插头页面里的主对话 API"，语义是错的。
    // 它其实是**酒保内部的全局接口预设**：子 Agent 没有被「推荐子agent」指定来源时，
    // 就用这里的连接配置与预设；改它不动酒馆任何设置，和插头页面的主对话 API 是两件事。
    mainPresetRow.innerHTML = '<div><div class="ofai-setting-label">扩展内全局 API 预设</div>'
        + '<div class="ofai-setting-desc">子 Agent 未单独指定接口时用这里；留空跟随酒馆当前 API。</div></div>';
    const mainPresetSel = document.createElement('select');
    mainPresetSel.className = 'ofai-setting-input ofai-setting-select';
    fillPresetSelect(mainPresetSel, listMainApiPresetOptions(), OFAI.settings.mainApiPreset || '', '');
    mainPresetSel.onchange = () => {
        OFAI.settings.mainApiPreset = mainPresetSel.value || '';
        saveSettings();
        syncMaxCtxInput();
        refreshCompactBudget();
    };
    mainPresetRow.appendChild(mainPresetSel);
    modelSection.appendChild(mainPresetRow);

    // ── 最大上下文（按接口独立设置）────────────────────────────────────────
    // 为什么按接口而不是只有一个全局值：同一套对话里主模型可能 200k、推荐的子agent 可能 1M
    // （或者反过来）。窗口填错的方向有两个坏处 —— 填小了提前压缩、填大了撞超窗，
    // 所以这里允许"每份接口一个数"，选中哪份接口就显示哪份的数。
    const maxCtxRow = document.createElement('div');
    maxCtxRow.className = 'ofai-setting-row';
    maxCtxRow.innerHTML = '<div><div class="ofai-setting-label">最大上下文（tokens）</div>'
        + '<div class="ofai-setting-desc">该接口可接收的最大长度。不确定就留空；填小会提前压缩，填大可能超出上限。</div></div>';
    const maxCtxInput = document.createElement('input');
    maxCtxInput.className = 'ofai-setting-input';
    maxCtxInput.type = 'number';
    maxCtxInput.min = '0';
    maxCtxInput.max = '10000000';
    maxCtxInput.step = '1000';
    maxCtxInput.placeholder = String(OFAI.settings.maxContextTokens || 1000000);
    const maxCtxMap = () => {
        if (!OFAI.settings.maxContextByPreset || typeof OFAI.settings.maxContextByPreset !== 'object') {
            OFAI.settings.maxContextByPreset = {};
        }
        return OFAI.settings.maxContextByPreset;
    };
    const syncMaxCtxInput = () => {
        const v = maxCtxMap()[mainPresetSel.value || ''];
        maxCtxInput.value = v ? String(v) : '';
    };
    maxCtxInput.onchange = () => {
        const n = Math.max(0, Math.min(10000000, Math.floor(Number(maxCtxInput.value) || 0)));
        const map = maxCtxMap();
        const key = mainPresetSel.value || '';
        if (n) map[key] = n;
        else delete map[key];
        maxCtxInput.value = n ? String(n) : '';
        saveSettings();
        refreshCompactBudget();
    };
    syncMaxCtxInput();
    maxCtxRow.appendChild(maxCtxInput);
    modelSection.appendChild(maxCtxRow);

    // ── 上下文压缩总控（从「模型与 API」移到「上下文」页，和工具明细瘦身组成完整的一组）──
    // 这里只展示由当前接口快照算出来的预算，不复制输入控件；窗口仍在「模型与 API → 上下文窗口」改。
    const budgetRow = document.createElement('div');
    budgetRow.className = 'ofai-setting-row ofai-compact-budget';
    budgetRow.innerHTML = '<div><div class="ofai-setting-label">当前预算</div></div>'
        + '<div class="ofai-compact-chips" aria-live="polite">'
        + '<span class="ofai-compact-chip" title="当前上下文窗口"><span>窗口</span><b data-k="window">—</b></span>'
        + '<span class="ofai-compact-chip" title="达到此用量自动压缩"><span>触发</span><b data-k="threshold">—</b></span>'
        + '<span class="ofai-compact-chip" title="压缩后逐字保留的预算"><span>原文</span><b data-k="retain">—</b></span>'
        + '<span class="ofai-compact-chip" title="最近一次请求占用"><span>上次</span><b data-k="used">—</b></span>'
        + '</div>';
    const chipVal = (k) => budgetRow.querySelector('[data-k="' + k + '"]');
    const fmtTok = (n) => {
        const v = Number(n);
        if (!Number.isFinite(v) || v < 0) return '—';
        return v >= 1000000 && v % 100000 === 0 ? (v / 1000000).toFixed(v % 1000000 === 0 ? 0 : 1) + 'M'
            : v >= 100000 ? Math.round(v / 1000) + 'k' : v.toLocaleString('en-US');
    };
    refreshCompactBudget = async () => {
        budgetRow.classList.toggle('is-off', OFAI.settings.compactionEnabled === false);
        try {
            const [{ currentContextInfo }, { lastContextUsage, resolveMainApiSnapshot }, { normalizeMainApiPreset }] = await Promise.all([
                import('../src/context-compact.js'), import('../src/api.js'), import('../src/env.js'),
            ]);
            const snap = resolveMainApiSnapshot(normalizeMainApiPreset(OFAI.settings.mainApiPreset));
            const info = currentContextInfo(snap);
            chipVal('window').textContent = fmtTok(info.window);
            chipVal('threshold').textContent = info.ok ? fmtTok(info.threshold) : '—';
            chipVal('retain').textContent = info.ok ? fmtTok(info.retain) : '—';
            const u = lastContextUsage();
            chipVal('used').textContent = u && Number.isFinite(Number(u.used)) ? (u.exact ? '' : '≈') + fmtTok(u.used) : '—';
    budgetRow.title = info.ok ? '已按当前接口预算计算' : ('当前配置不触发自动压缩：' + (info.reason || '窗口/输出上限不满足条件'));
            if (!info.ok) budgetRow.classList.add('is-warn'); else budgetRow.classList.remove('is-warn');
        } catch {
            budgetRow.title = '暂时读不到当前模型预算；不影响配置保存';
        }
    };

    const compactRow = document.createElement('div');
    compactRow.className = 'ofai-setting-row';
    compactRow.innerHTML = '<div><div class="ofai-setting-label">自动摘要压缩</div>'
        + '<div class="ofai-setting-desc">达到阈值自动把较早对话压成分节摘要，最近原文保留。压缩失败不会挡住本次发送。</div></div>';
    // 旧名字仍可被深链/设置查找找到（原来这个开关叫「自动压缩上下文」/「上下文自动压缩」）。
    compactRow.querySelector('.ofai-setting-label').dataset.ofaiAlias = '自动压缩上下文 上下文自动压缩';
    const compactTog = toggleEl(OFAI.settings.compactionEnabled !== false);
    compactTog.onclick = () => {
        compactTog.classList.toggle('active');
        OFAI.settings.compactionEnabled = compactTog.classList.contains('active');
        saveSettings();
        refreshCompactBudget();
    };
    compactRow.appendChild(compactTog);

    const manualRow = document.createElement('div');
    manualRow.className = 'ofai-setting-row';
    manualRow.innerHTML = '<div><div class="ofai-setting-label">立即压缩一次</div>'
        + '<div class="ofai-setting-desc">立即整理一次；只影响之后发给模型的内容，不删本机原文。</div>'
        + '<div class="ofai-compact-result" aria-live="polite" hidden></div></div>';
    const runCompactBtn = document.createElement('button');
    runCompactBtn.type = 'button';
    runCompactBtn.className = 'ofai-setting-btn ofai-compact-run';
    runCompactBtn.innerHTML = iconSvg('zap', 14) + '<span>立即压缩</span>';
    let compactRunning = false;
    runCompactBtn.onclick = async () => {
        if (compactRunning) return;
        const resultEl = manualRow.querySelector('.ofai-compact-result');
        const say = (text, tone) => { resultEl.hidden = false; resultEl.className = 'ofai-compact-result ' + (tone || 'info'); resultEl.textContent = text; };
        if (OFAI.isGenerating) { say('正在生成中，等这一轮结束再压缩', 'warn'); return; }
        compactRunning = true; runCompactBtn.disabled = true;
        say('正在压缩，可能几十秒…', 'info');
        try {
            const { runCompactNow } = await import('./cmd-sheet.js');
            const res = await runCompactNow();
            if (res && res.ok) { say(res.message || '已压缩', 'ok'); refreshCompactBudget(); }
            else say((res && res.message) || '没有压缩：当前历史不够或未达到压缩条件', (res && res.reason === 'error') ? 'err' : 'warn');
        } catch (e) {
            say('压缩失败：' + ((e && e.message) || e), 'err');
        } finally {
            compactRunning = false; runCompactBtn.disabled = false;
        }
    };
    manualRow.appendChild(runCompactBtn);

    // 卡片内顺序：预算 → 自动开关 → 手动压一次 → 较早工具明细瘦身（trimBox 在上下文页早期创建）。
    compactSection.insertBefore(budgetRow, trimBox);
    compactSection.insertBefore(compactRow, trimBox);
    compactSection.insertBefore(manualRow, trimBox);
    void refreshCompactBudget();

    const presetRow = document.createElement('div');
    presetRow.className = 'ofai-setting-row';
    presetRow.innerHTML = '<div><div class="ofai-setting-label">子 Agent 补全预设</div></div>';
    const presetSel = document.createElement('select');
    presetSel.className = 'ofai-setting-input ofai-setting-select';
    fillPresetSelect(presetSel, listWorkerCompletionPresetOptions(), OFAI.settings.workerLlmPreset || '', '');
    presetSel.onchange = () => { OFAI.settings.workerLlmPreset = presetSel.value || ''; saveSettings(); };
    presetRow.appendChild(presetSel);
    modelSection.appendChild(presetRow);

    // general 在开面板时就已挂进 paneOf.general，这里不用再 append（原来是 content.appendChild(general)）

    // ── 推荐子agent + 协作偏好（实现都在 ui/settings-agents.js，这里只管挂上去）──
    // 推荐子agent 归「模型与 API」：它选的就是模型；协作偏好归「工作区与协作」，
    // 因为它的正文是工作区里的一个 md 文件，跟着工作区走。
    try {
        paneOf.model.appendChild(buildRecommendedAgentsSection().section);
    } catch (e) {
        failToast('推荐子 Agent 未能加载。关闭设置后重新打开。', e);
    }
    try {
        paneOf.ws.appendChild(buildCollabSection().section);
    } catch (e) {
        failToast('协作偏好未能加载。关闭设置后重新打开。', e);
    }

    const wsSection = document.createElement('div');
    wsSection.className = 'ofai-setting-section';
    wsSection.innerHTML = '<div class="ofai-setting-section-title">工作区权限</div>';
    const wsHint = document.createElement('div');
    wsHint.className = 'ofai-setting-desc ofai-keep-desc';
    wsHint.style.margin = '0 0 10px';
    wsHint.textContent = '仅当前工作区生效，各工作区独立。';
    wsSection.appendChild(wsHint);
    // 常驻说明：「提示词模板」在场时，权限这一节里始终留一行（一次性弹窗关掉之后就只剩它）。
    // 放在权限开关**上面**：它说明的正是"下面这些开关管不到什么"，先看到结论再调开关。
    const ejsNoticeLine = buildEjsNoticeLine();
    if (ejsNoticeLine) wsSection.appendChild(ejsNoticeLine);
    // 「当前工作区是谁」那一块（用户口径："顺带让用户在设置里还能看到当前工作区 id 之类的"）。
    // 为什么要在这里给出 id：模板里凡是读/写工作区的接口，第一个参数都必须写**目标**
    // （不写就报错），而**推荐写 id**（工作区改名后照样有效）。所以用户必须有一个地方
    // 能一眼看到、能直接抄走这个 id —— 设置面板就是那个地方。
    // 参考信息（当前工作区 id）挪到本节最后：先给"要动的开关"，再给"要抄的 id"。
    let policy = getWsPolicy();
    try { policy = await loadWsPolicy(); } catch { /* 用缓存 */ }
    const addWsToggle = (label, desc, key) => {
        const row = document.createElement('div');
        row.className = 'ofai-setting-row';
        row.innerHTML = '<div><div class="ofai-setting-label">' + label + '</div><div class="ofai-setting-desc">' + desc + '</div></div>';
        const tog = toggleEl(!!policy[key]);
        tog.onclick = () => {
            tog.classList.toggle('active');
            const want = tog.classList.contains('active');
            // 写盘放下一轮任务：await 出来的续体会在**这一帧画出去之前**跑完，
            // 里面一旦有读写布局的动作，开关的视觉更新就要晚一帧（实测 54 ms）。
            setTimeout(async () => {
                try {
                    policy = await saveWsPolicy({ [key]: want });
                } catch (e) {
                    tog.classList.toggle('active');
                    failToast('权限设置未保存，请再次切换开关重试。', e);
                }
            }, 0);
        };
        row.appendChild(tog);
        wsSection.appendChild(row);
    };
    addWsToggle('严格沙盒', '开启后脚本隔离运行，不能访问页面。', 'strictSandbox');
    addWsToggle('页面访问', '允许脚本读取页面内容，只在需要时开启。', 'pageAccess');
    addWsToggle('允许 AI 调用 Python / bash / Linux', '默认关闭。关闭时 AI 只能运行隔离的 JavaScript；开启后允许 Python、bash 和 Linux 虚拟机在浏览器内运行并读写当前工作区的普通文件。这些运行时不是页面沙盒，联网能力也随它开放。', 'allowNativeScripts');
    addWsToggle('查看其他扩展', '允许 AI 查看已安装的其他扩展。', 'otherExtensions');
    addWsToggle('允许 AI 修改权限文件', '允许 AI 修改本工作区的权限设置。', 'aiCanEditPolicy');
    // 这一块是"抄 id"的参考信息，不是开关：放在开关下面，用户先看能改什么，再去看 id。
    wsSection.appendChild(buildWorkspaceIdBlock());
    // 这里原本还有一个 allowGlobals 输入框。它的作用只是"额外把几个页面全局变量递进脚本"，
    // 而且只在脚本跑在页面上下文时生效 —— 严格沙盒一开就完全不会被读取，
    // 对普通用户来说既看不懂、填了也没用，所以从界面撤掉。
    // 能力本身保留：需要时直接改 ws/.ofai/settings.json 的 allowGlobals 字段（该文件里有说明）。
    // 「工作区权限」归「权限」页（原来是这一栏）：它和「自动应用改动」是同一个问题的两面 ——
    // 一个说"能碰哪里"，一个说"碰的时候要不要问我"。
    paneOf.perm.appendChild(wsSection);

    const netSection = document.createElement('div');
    netSection.className = 'ofai-setting-section';
    netSection.innerHTML = '<div class="ofai-setting-section-title">网页访问与脚本</div>';
    const proxyTa = document.createElement('textarea');
    proxyTa.className = 'ofai-ask-input';
    proxyTa.rows = 4;
    proxyTa.placeholder = '每行一条：线路名 | 地址模板，{url} 处填目标网址';
    proxyTa.value = formatFetchRoutes(OFAI.settings.fetchRoutes);
    if (!proxyTa.value && OFAI.settings.fetchProxyTemplate) proxyTa.value = formatFetchRoutes(parseFetchRoutes(OFAI.settings.fetchProxyTemplate));
    proxyTa.onchange = () => {
        OFAI.settings.fetchRoutes = parseFetchRoutes(proxyTa.value);
        OFAI.settings.fetchProxyTemplate = '';
        saveSettings();
    };

    // 这一条是"能不能读到网页"的关键：浏览器不允许一个网页去读别人的内容（跨站策略），
    // 所以直连多半会失败；酒馆自带的接口由服务器发请求，不受这个限制。
    addToggle('允许通过酒馆服务器抓取网页和搜索', '浏览器常被跨站限制拦住；开启后由酒馆服务器代抓，关闭则仅直连。', 'allowServerFetch', null, netSection);

    // 工作区体积上限已挪到「存储与备份」组（它本来就是存储相关的设置）。

    // 下面三项是原始 JSON / 少用的路由配置，普通用户看不懂、也不知道填什么。
    // 但它们是**真在用的**（联网搜索、非 JS 脚本运行时、私有抓取代理），而且 AI 可以通过
    // library_write ofai/searchProviders / ofai/scriptRuntimes 帮你填。
    // 所以不删：全折进「高级设置」，默认收起来，需要的人点开就能改，并配人话说明。
    const adv = document.createElement('details');
    adv.className = 'ofai-advanced';
    const advSum = document.createElement('summary');
    advSum.textContent = '高级设置';
    adv.appendChild(advSum);

    // 抓取线路折进高级设置：绝大多数人不需要它（浏览器直连 + 酒馆服务器代抓已经覆盖常见情况），
    // 只有要指定私有代理 / 本机小助手时才有用，属于典型的高级项。
    const proxyLabel = document.createElement('div');
    proxyLabel.className = 'ofai-setting-label';
    proxyLabel.style.marginTop = '12px';
    proxyLabel.textContent = '抓取线路';
    const proxyHint = document.createElement('div');
    proxyHint.className = 'ofai-setting-desc';
    proxyHint.textContent = '每行一条线路，{url} 代表目标网址。一般留空即可。';
    adv.appendChild(proxyLabel);
    adv.appendChild(proxyHint);
    adv.appendChild(proxyTa);

    const provLabel = document.createElement('div');
    provLabel.className = 'ofai-setting-label';
    provLabel.style.marginTop = '12px';
    provLabel.textContent = '额外搜索源';
    const provHint = document.createElement('div');
    provHint.className = 'ofai-setting-desc';
    provHint.textContent = '留空时使用酒馆自带搜索。仅在添加其他搜索服务时填写。';
    adv.appendChild(provLabel);
    adv.appendChild(provHint);
    const provTa = document.createElement('textarea');
    provTa.className = 'ofai-ask-input';
    provTa.rows = 5;
    provTa.value = JSON.stringify(OFAI.settings.searchProviders || [], null, 2);
    provTa.onchange = () => {
        try {
            OFAI.settings.searchProviders = JSON.parse(provTa.value);
            saveSettings();
        } catch (e) { failToast('「额外搜索源」格式有误，未保存。检查括号、引号和逗号是否正确。', e); }
    };
    adv.appendChild(provTa);

    const rtLabel = document.createElement('div');
    rtLabel.className = 'ofai-setting-label';
    rtLabel.style.marginTop = '12px';
    rtLabel.textContent = '脚本运行环境';
    const rtHint = document.createElement('div');
    rtHint.className = 'ofai-setting-desc';
    rtHint.textContent = '默认使用内置 JavaScript，不用改。需要运行 Python 时再填自己的服务地址。';
    adv.appendChild(rtLabel);
    adv.appendChild(rtHint);
    const rtTa = document.createElement('textarea');
    rtTa.className = 'ofai-ask-input';
    rtTa.rows = 5;
    rtTa.value = JSON.stringify(OFAI.settings.scriptRuntimes || [], null, 2);
    rtTa.onchange = () => {
        try {
            OFAI.settings.scriptRuntimes = JSON.parse(rtTa.value);
            saveSettings();
        } catch (e) { failToast('「脚本运行环境」格式有误，未保存。检查括号、引号和逗号是否正确。', e); }
    };
    adv.appendChild(rtTa);

    netSection.appendChild(adv);
    paneOf.net.appendChild(netSection);

    // ── DeepSeek 应用 API（2026-11-13 开放的「全家桶」）──────────────────────
    // 搜索 / 抓取 / OCR / 语音 走的是 api.deepseek.com 的独立接口，
    // 浏览器直连可行（它回显 Origin、允许 authorization 头），但需要一个明文 key：
    // 酒馆的渠道 key 在服务端密钥库里，前端读不到，所以这里单独收一个。
    const dsSection = document.createElement('div');
    dsSection.className = 'ofai-setting-section';
    dsSection.innerHTML = '<div class="ofai-setting-section-title">DeepSeek 搜索与语音</div>';

    // 两份密钥的存放、可见对象与明文/加密情况直接写在各自下面；不藏进 ⓘ，也不含糊说“服务端”。
    const dsMeta = document.createElement('div');
    dsMeta.className = 'ofai-ds-meta';
    const dsDesc = document.createElement('div');
    dsDesc.className = 'ofai-setting-desc ofai-keep-desc ofai-ds-feature';
    dsDesc.textContent = '用于网页读取、文字识别、语音转文字；按量计费。';
    const dsSource = document.createElement('div');
    dsSource.className = 'ofai-secret-source';
    dsSource.setAttribute('role', 'status');
    dsSource.setAttribute('aria-live', 'polite');
    const dsSourceLabel = document.createElement('span');
    dsSourceLabel.textContent = '当前使用';
    const dsSourceValue = document.createElement('b');
    dsSource.append(dsSourceLabel, dsSourceValue);
    dsMeta.append(dsDesc, dsSource);
    dsSection.appendChild(dsMeta);

    const paintDsKeyStatus = () => {
        const st = getDeepSeekKeyStatus();
        dsSource.dataset.source = st.source;
        dsSourceValue.textContent = st.source === 'local'
            ? (st.hasAccount ? '仅本地缓存 · 优先于账号' : '仅本地缓存')
            : (st.source === 'account' ? '酒馆账号' : (st.localAvailable ? '未设置' : '未设置 · 本地缓存不可用'));
    };

    const localKeyRow = document.createElement('div');
    localKeyRow.className = 'ofai-setting-row ofai-secret-row';
    localKeyRow.innerHTML = '<div class="ofai-secret-copy">'
        + '<div class="ofai-secret-title"><div class="ofai-setting-label">DeepSeek 密钥</div>'
        + '<span class="ofai-secret-scope">仅本地缓存 · 优先</span></div>'
        + '<div class="ofai-secret-sub">明文存此浏览器；不随账号上传</div></div>';
    const localKeyInput = document.createElement('input');
    localKeyInput.className = 'ofai-setting-input';
    localKeyInput.type = 'password';
    localKeyInput.autocomplete = 'off';
    localKeyInput.spellcheck = false;
    localKeyInput.placeholder = '未设置';
    localKeyInput.setAttribute('aria-label', 'DeepSeek 密钥（仅本地缓存，优先使用）');
    localKeyInput.value = readLocalDeepSeekKey();
    localKeyInput.onchange = () => {
        const saved = writeLocalDeepSeekKey(localKeyInput.value);
        localKeyInput.value = saved.key;
        if (!saved.ok) {
            failToast('仅本地缓存的密钥未保存。浏览器没有允许此站点写入本地存储。', saved.error);
        }
        paintDsKeyStatus();
    };
    localKeyRow.appendChild(localKeyInput);
    dsSection.appendChild(localKeyRow);

    const dsKeyRow = document.createElement('div');
    dsKeyRow.className = 'ofai-setting-row ofai-secret-row';
    dsKeyRow.innerHTML = '<div class="ofai-secret-copy">'
        + '<div class="ofai-secret-title"><div class="ofai-setting-label">DeepSeek 密钥</div>'
        + '<span class="ofai-secret-scope">随酒馆账号</span></div>'
        + '<div class="ofai-secret-sub">明文存酒馆服务器；管理员能直接查看</div></div>';
    const dsKeyInput = document.createElement('input');
    dsKeyInput.className = 'ofai-setting-input';
    dsKeyInput.type = 'password';
    dsKeyInput.autocomplete = 'off';
    dsKeyInput.spellcheck = false;
    dsKeyInput.placeholder = '未设置';
    dsKeyInput.setAttribute('aria-label', 'DeepSeek 密钥（随酒馆账号保存）');
    dsKeyInput.value = readAccountDeepSeekKey();
    dsKeyInput.onchange = () => {
        // 这一栏仍是旧的账号同步版本：酒馆最终把 extensionSettings 原文明文写进服务器设置。
        OFAI.settings.dsApiKey = String(dsKeyInput.value || '').trim();
        dsKeyInput.value = OFAI.settings.dsApiKey;
        saveSettings();
        paintDsKeyStatus();
    };
    dsKeyRow.appendChild(dsKeyInput);
    dsSection.appendChild(dsKeyRow);
    paintDsKeyStatus();

    // TTS 曾暴露一个「朗读音色」下拉，但实际没有朗读入口或播放器：只有模型偶尔调用
    // ds_speak 写一个应用内无法预览的 wav。已撤掉这个伪设置与模型工具；听写转文字仍保留。

    // DeepSeek 那套是「联网 / 搜索 / 语音」能力，归「联网与工具」：密钥在模型页会让人以为它是模型来源。
    paneOf.net.appendChild(dsSection);

    // ── 存储与备份 ──────────────────────────────────────────────────────
    // 这一组回答三件事：东西存在哪、会不会丢、服务端那份怎么管。
    // 分类名已经写在标题栏上了，这里不再重复一遍"存储与备份"。
    const storeSection = document.createElement('div');
    storeSection.className = 'ofai-setting-section';
    storeSection.innerHTML = '<div class="ofai-setting-section-title">存储与备份</div>';
    // 顶部状态随真实漫游/待上传情况变：关闭=黄风险；开启但还有待上传=黄且明说几条；
    // 开启且全部已上传=绿安心；还没核对完=中性核对中，不在加载时先吓用户一跳。
    const storeDesc = document.createElement('div');
    storeDesc.className = 'ofai-notice ofai-storage-safety is-checking';
    storeDesc.innerHTML = '<span class="ofai-notice-ico" aria-hidden="true">' + iconSvg('alert-triangle', 18) + '</span>'
        + '<div><div class="ofai-notice-title">正在核对上传状态…</div>'
        + '<div class="ofai-notice-desc">暂不能确认是否可从账号恢复</div></div>';
    storeSection.appendChild(storeDesc);

    // 工作区体积上限（从「联网与脚本」挪过来的，本来就和存储有关）
    const capRow = document.createElement('div');
    capRow.className = 'ofai-setting-row';
    capRow.innerHTML = '<div><div class="ofai-setting-label">工作区文件大小上限</div></div>';
    const capInput = document.createElement('input');
    capInput.className = 'ofai-setting-input';
    capInput.type = 'number';
    capInput.min = '1';
    capInput.step = '1';
    // 存的是字节（真字节：StorageManager 的上限），界面按 MB 显示 —— 52428800 这种数字没人读得懂
    const bytesToMb = (b) => Math.max(1, Math.round((Number(b) || 52428800) / 1048576));
    capInput.value = bytesToMb(OFAI.settings.maxWorkspaceBytes);
    capInput.onchange = () => {
        const mb = clampInt(capInput.value, 1, 4096, 50);
        capInput.value = mb;
        OFAI.settings.maxWorkspaceBytes = mb * 1048576;
        saveSettings();
    };
    const capField = document.createElement('div');
    capField.className = 'ofai-inline-field';
    const capUnit = document.createElement('span');
    capUnit.className = 'ofai-inline-hint';
    capUnit.textContent = 'MB';
    capField.append(capInput, capUnit);
    capRow.appendChild(capField);
    storeSection.appendChild(capRow);

    // setting-row 是 space-between 布局：里面放几个按钮时会各占一角、中间留大片空白，
    // 看起来像输入框。这里统一按内容宽度排。
    const flatBtn = (btn, label) => {
        btn.textContent = label;
        btn.style.flex = '0 0 auto';
        btn.style.width = 'auto';
        btn.style.whiteSpace = 'nowrap';
        return btn;
    };
    // 状态用「短状态标 + 数字」扫读，不再写成带句号的段落。
    const setStoragePill = (el, tone, text, icon) => {
        el.className = 'ofai-quiet-tag ofai-storage-pill ofai-quiet-tag-' + tone;
        el.innerHTML = iconSvg(icon, 11) + '<span></span>';
        el.lastElementChild.textContent = text;
    };
    const storageFacts = (el, rows) => {
        el.replaceChildren();
        for (const row of rows) {
            const chip = document.createElement('span');
            chip.className = 'ofai-compact-chip';
            const k = document.createElement('span');
            const v = document.createElement('b');
            k.textContent = row[0];
            v.textContent = row[1];
            chip.append(k, v);
            el.appendChild(chip);
        }
        if (!rows.length) el.style.display = 'none';
        else el.style.display = '';
    };

    const localRow = document.createElement('div');
    localRow.className = 'ofai-setting-row';
    const localText = document.createElement('div');
    localText.innerHTML = '<div class="ofai-label-line"><div class="ofai-setting-label">本机存储</div>'
        + '<span class="ofai-storage-pill" id="ofai-local-storage-state"></span></div>';
    const localState = localText.querySelector('#ofai-local-storage-state');
    const localDesc = document.createElement('div');
    localDesc.className = 'ofai-setting-desc ofai-keep-desc ofai-storage-facts';
    localDesc.id = 'ofai-local-storage-facts';
    localText.appendChild(localDesc);
    localRow.appendChild(localText);
    const persistBtn = document.createElement('button');
    persistBtn.className = 'ofai-header-btn';
    persistBtn.textContent = '申请存储保护';
    persistBtn.style.display = 'none';
    persistBtn.style.flex = '0 0 auto';
    persistBtn.style.whiteSpace = 'nowrap';
    localRow.appendChild(persistBtn);
    storeSection.appendChild(localRow);

    // 「问不到」和「没保护」是两件事，界面上必须分开说 ——
    // 明文 http 访问时浏览器根本不暴露这个接口，写成"未受保护"会让用户以为是设置问题。
    const paintLocal = () => {
        const s = OFAI.storage || {};
        const facts = [];
        if (!OFAI.idbAvailable) {
            setStoragePill(localState, 'warn', '不可用 · 刷新易丢', 'alert-triangle');
        } else if (!s.supported) {
            setStoragePill(localState, 'warn', '未受保护 · 可能被清理', 'alert-triangle');
        } else if (s.persisted) {
            setStoragePill(localState, 'ok', '已受保护', 'check');
        } else {
            setStoragePill(localState, 'warn', '磁盘不足可能清理', 'alert-triangle');
        }
        if (Number(s.usage) >= 0) {
            facts.push(['占用', formatBytes(s.usage)]);
            if (Number(s.quota) > 0) facts.push(['配额', formatBytes(s.quota)]);
        }
        storageFacts(localDesc, facts);
        persistBtn.style.display = (s.supported && !s.persisted && OFAI.idbAvailable) ? '' : 'none';
    };
    paintLocal();
    persistBtn.onclick = async () => {
        persistBtn.disabled = true;
        try {
            const info = await ensurePersistentStorage();
            await refreshStorageInfo();
            paintLocal();
            if (info.persisted) toast('success', '已获得存储保护');
            else toast('info', '浏览器未授予存储保护。可以继续使用，但请保持「服务器漫游」开启。');
        } catch (e) {
            failToast('存储保护申请未完成。浏览器可能未批准，可再次申请。', e);
        } finally {
            persistBtn.disabled = false;
        }
    };

    const remoteRow = document.createElement('div');
    remoteRow.className = 'ofai-setting-row';
    // 「服务器漫游」名称本身不直观，所以上方安全条按真实开关/待传状态解释开启后的效果；
    // 这里不再重复挂一个 ⓘ。关闭的真实后果由安全条和确认状态一起表达。
    remoteRow.innerHTML = '<div><div class="ofai-setting-label">服务器漫游</div></div>';
    const syncTog = toggleEl(OFAI.settings.accountSyncEnabled !== false);
    // 顶部只报真实的保护状态：开漫游且全已上传=绿；开着但仍有待传/未知=黄并明说原因；
    // 关闭=黄且说清只在本机；核对中=中性。不在“已经开启”时仍用一句笼统的会丢提示吓人。
    let storageSafetyInfo = null;
    const paintStorageSafety = (checking = false) => {
        const view = storageSafetyPresentation(syncTog.classList.contains('active'), storageSafetyInfo, checking);
        storeDesc.className = 'ofai-notice ofai-storage-safety is-' + view.tone;
        storeDesc.innerHTML = '<span class="ofai-notice-ico" aria-hidden="true">' + iconSvg(view.icon, 18) + '</span>'
            + '<div><div class="ofai-notice-title"></div><div class="ofai-notice-desc"></div></div>';
        storeDesc.querySelector('.ofai-notice-title').textContent = view.title;
        storeDesc.querySelector('.ofai-notice-desc').textContent = view.desc;
    };
    // 初始状态要与**真实判据**一致（按设备、读本机 localStorage）。这里直接问 account-sync，
    // 不自己读老字段 —— 两处各判一次迟早会出现"开关显示开着、实际是关的"。
    import('../src/account-sync.js').then((m) => {
        try { syncTog.classList.toggle('active', m.accountSyncEnabled()); } catch { /* 读不到就保持默认 */ }
        paintStorageSafety(false);
    }).catch(() => { paintStorageSafety(false); });
    syncTog.onclick = async () => {
        const next = !syncTog.classList.contains('active');
        const prevSafety = storageSafetyInfo;
        // 关掉时要做一次"把服务器内容全部取回本机"，可能要好一会儿 —— 期间把开关禁用并如实显示
        // "拉取中…"，别让用户以为点坏了、也别让他连点两次。
        const prevLabel = syncStatus.textContent;
        syncTog.classList.toggle('active', next);
        syncTog.style.pointerEvents = 'none';
        syncTog.style.opacity = '0.6';
        syncStatus.textContent = next ? '状态：正在开启漫游（先上传本机内容，再取回服务器上已有的）…' : '状态：正在把服务器上的内容取回本机…';
        storageSafetyInfo = null;
        paintStorageSafety(true);
        try {
            const { setAccountSyncEnabled } = await import('../src/account-sync.js');
            const r = await setAccountSyncEnabled(next);
            if (r && r.ok === false) {
                // 开关显示必须跟真实状态走：切换失败时 enabled 仍是旧值；
                // "已开启但首次上传失败"时 enabled 为 true，不能把开关显示成关。
                syncTog.classList.toggle('active', typeof r.enabled === 'boolean' ? r.enabled : !next);
                failToast(r.error || '设置未保存。重试；若仍失败，请检查浏览器是否允许本机存储。');
                // 真开启成功但首次上传失败时旧计数已不可信；保持“未确认”，随后 refreshPending 给真值。
                storageSafetyInfo = syncTog.classList.contains('active') === !next ? prevSafety : null;
            }
            syncStatus.textContent = '状态：' + syncDetail();
            paintStorageSafety(false);
            // 关掉备份之后**必须**重算一次并照旧显示待上传条数：关掉只是"不再自动传"，
            // 已存在的待传项一条都不会少（谁都不许因为关开关而把它们清空或显示成 0）。
            refreshPending(true);
        } catch (e) {
            syncTog.classList.toggle('active', !next);
            syncStatus.textContent = prevLabel;
            storageSafetyInfo = prevSafety;
            paintStorageSafety(false);
            failToast('设置未保存。重试；若仍失败，请检查浏览器是否允许本机存储。', e);
        } finally {
            syncTog.style.pointerEvents = '';
            syncTog.style.opacity = '';
        }
    };
    remoteRow.appendChild(syncTog);
    storeSection.appendChild(remoteRow);

    const syncStatus = document.createElement('div');
    // 状态是两行（结论 + 这次做了什么），所以要 pre-line：不然 \n 会被压成空格。
    syncStatus.className = 'ofai-setting-desc ofai-sync-status ofai-keep-desc';
    // 状态词一律翻成中文：服务端给的是 idle / syncing / error 这类内部词，
    // 直接显示出来用户只看到一个英文单词，等于没写。
    const SYNC_STATE_CN = {
        idle: '暂无动作',   // 绝不能写"已全部上传"：它只表示"这一刻没有正在进行的上传"
        syncing: '正在上传…',
        uploading: '正在传…',
        downloading: '正在取回备份…',
        error: '同步失败，稍后自动重试',
        off: '已关闭',
        disabled: '已关闭',
    };
    const syncDetail = () => {
        const st = OFAI.accountSync || {};
        let raw = String(st.detail || st.state || '').trim();
        if (!raw) return '尚未同步';
        if (/^[\x21-\x7e]+$/.test(raw)) return SYNC_STATE_CN[raw.toLowerCase()] || '状态未知';
        raw = raw.replace(/\*\*/g, '');
        // 兜底：内部文件名 / 英文报错万一漏到这里，整句换成一句人话。
        // 这些串用户既改不了也删不掉，摆出来只是噪音（与 account-sync.js 同一口径）。
        if (/ofai-[\w-]|\.json(\.gz)?\b|timed out|failed to fetch|networkerror/i.test(raw)) {
            return '部分内容未能下载，正在重试';
        }
        return raw;
    };
    syncStatus.textContent = '状态：' + syncDetail();
    // 顶部安全条已经随漫游/待传真实变化；这个技术状态串不再作为一节 ⓘ 的正文或额外小字常驻。

    // ── 待上传（尚未备份）─────────────────────────────────────────────────────
    // 计划 §7：用户的原话是"关掉服务器备份之后，本地内容就变成了孤立的资产" ——
    // 他需要知道**哪些还没备份**。所以这一行是**常显**的，不是只在出错时冒出来。
    // 数字来自 account-sync.js 的 pendingUploadSnapshot()（判据只有那一处）；
    // 这里刻意不自己算 —— 两处各算一个数，迟早会有两个不一致的说法。
    const pendingRow = document.createElement('div');
    pendingRow.className = 'ofai-setting-row';
    const pendingText = document.createElement('div');
    pendingText.innerHTML = '<div class="ofai-setting-label">待上传</div>';
    const pendingDesc = document.createElement('div');
    pendingDesc.className = 'ofai-setting-desc ofai-keep-desc ofai-status-value';
    pendingDesc.id = 'ofai-pending-upload-text';
    pendingDesc.textContent = '正在统计…';
    pendingText.appendChild(pendingDesc);
    pendingRow.appendChild(pendingText);
    // 「重新统计」必须是显式按钮：它要读一次服务器清单 + 把本机全部实体哈希一遍，
    // 不适合每次重画都自动做；而用户想核实时得有个明确的入口（不做隐藏手势）。
    const pendingBtn = flatBtn(document.createElement('button'), '重新统计');
    pendingBtn.className = 'ofai-header-btn';
    pendingBtn.onclick = () => refreshPending(true);
    pendingRow.appendChild(pendingBtn);
    // ── 这里**曾经**有一个「库大也自动备份」按钮，2026-11-29 移除 ────────────────
    // 它的作用是"库超过 96 MB 时也放行自动备份"。真实后果：放行 → 按需索引没走通 →
    // 整库 getAll（255 MB）→ 渲染进程 Out of Memory，页面再也打不开。
    // 也就是说它卖的是一个必然崩的选项，用户点的时候完全想不到这一点。
    // 现在按需路径不受闸门影响（该传的照传），闸门只保护"把整库读进内存"这一件事，
    // 不再交给用户去选 —— 所以这个按钮没有存在的理由了。
    // 设置里的 `autoSyncAllowHuge` 字段保留读入（老配置不报错），但已经没有任何代码看它。
    storeSection.appendChild(pendingRow);

    async function refreshPending(force) {
        pendingBtn.disabled = true;
        storageSafetyInfo = null;
        paintStorageSafety(false);
        try {
            const { pendingUploadSnapshot } = await import('../src/account-sync.js');
            const info = await pendingUploadSnapshot({ force: !!force });
            pendingDesc.textContent = buildPendingUploadText(info);
            pendingDesc.classList.toggle('is-warn', !(info && info.known === true && Number(info.count) === 0));
            storageSafetyInfo = info || { known: false };
            paintStorageSafety(false);
            OFAI.settings.pendingSync = {
                known: info.known === true, count: Number(info.count), total: Number(info.total),
                text: String(info.text || ''), invariant: String(info.invariant || ''),
                unreachableReason: String(info.unreachableReason || ''), checkedAt: Number(info.checkedAt) || Date.now(),
            };
            // ── 状态行必须和这一行说同一句话 ────────────────────────────────────
            // 曾经出过：上面写「状态：已全部上传」，下面写「240 条待上传」。
            // 两句都是我们自己的界面写的，用户当然会问"是不是冲突了" —— 冲突的是文案，不是数据。
            // 口径统一到这一处：只要本机还有没上传的，状态行就说"还有 N 条没上传"；
            // 一条都没有才允许说"已全部上传"。
            const n = Number(info && info.count);
            if (info && info.known === true && Number.isFinite(n) && n > 0) {
                syncStatus.textContent = '状态：本机还有 ' + n + ' 条没上传（其余已在服务器上）';
            } else {
                syncStatus.textContent = '状态：' + syncDetail();
            }
        } catch (e) {
            // 数不出来就**如实说数不出来**，绝不留一个旧数字或者显示 0
            pendingDesc.textContent = buildPendingUploadText({
                known: false, unreachableReason: '统计失败：' + ((e && e.message) || e),
            });
            pendingDesc.classList.add('is-warn');
            storageSafetyInfo = { known: false };
            paintStorageSafety(false);
            syncStatus.textContent = '状态：' + syncDetail();
        } finally {
            pendingBtn.disabled = false;
        }
    }

    const backRow = document.createElement('div');
    backRow.className = 'ofai-setting-row';
    const backText = document.createElement('div');
    // 标题跟着上面那个开关一起改口径（「漫游」）：这里显示的是**服务器上现在有什么**，
    // 不是"备份文件"。下面的描述仍然会说清条数与占用大小。
    backText.innerHTML = '<div class="ofai-setting-label">服务器上的内容</div>';
    const backDesc = document.createElement('div');
    backDesc.className = 'ofai-setting-desc ofai-keep-desc ofai-storage-facts';
    backDesc.textContent = '正在读取…';
    backText.appendChild(backDesc);
    backRow.appendChild(backText);
    // 「重新检查」必须待在这一行里：它检查的就是这一行显示的东西。
    // 放在下面那排按钮里（跟"立即同步""删除"并排）时，用户看不出来它到底在检查什么。
    const recheckBtn = flatBtn(document.createElement('button'), '重新检查');
    recheckBtn.className = 'ofai-header-btn';
    recheckBtn.onclick = async () => {
        recheckBtn.disabled = true;
        paintLocal();
        await inspectRemote(recheckBtn);
        paintLocal();
    };
    backRow.appendChild(recheckBtn);
    storeSection.appendChild(backRow);

    // 服务端那一行：条数与占用**只来自清单里的实体索引**（条数 = 索引条数，占用 = 各条 size 之和）。

    const paintBackup = (info) => {
        const r = info || OFAI.remoteBackup || {};
        if (!r.exists) {
            backDesc.textContent = r.error ? '暂无 · ' + r.error : '暂无备份';
            return;
        }
        const b = Number(r.entityBytes) >= 0 ? formatBytes(r.entityBytes) : '占用未知';
        const rows = [['条目', String(Number(r.entityCount || 0))], ['占用', b]];
        const ts = Number(r.updatedAt);
        if (ts > 0) {
            const d = new Date(ts), p = (n) => String(n).padStart(2, '0');
            rows.push(['更新', p(d.getMonth() + 1) + '/' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())]);
        }
        storageFacts(backDesc, rows);
    };


    const inspectRemote = async (btn) => {
        const prev = backDesc.textContent;
        backDesc.textContent = '正在读取…';
        try {
            const { remoteBackupInfo } = await import('../src/account-sync.js');
            paintBackup(await remoteBackupInfo());
        } catch (e) {
            backDesc.textContent = prev;
            failToast('无法读取服务器备份清单。请稍后点击「重新检查」', e);
        } finally {
            if (btn) btn.disabled = false;
        }
    };

    const btnRow = document.createElement('div');
    btnRow.className = 'ofai-setting-row';
    btnRow.style.flexWrap = 'wrap';
    btnRow.style.justifyContent = 'flex-start';
    btnRow.style.gap = '8px';

    const syncBtn = flatBtn(document.createElement('button'), '立即同步');
    syncBtn.style.fontWeight = '600';
    syncBtn.className = 'ofai-header-btn';
    syncBtn.onclick = async () => {
        syncBtn.disabled = true;
        try {
            const { reconcileAccount, withManualSync } = await import('../src/account-sync.js');
            const { bindWorkspaceFromSettings } = await import('../src/persist.js');
            // 手动同步 = 用户自己按的这一次：绕过"库太大就不自动整库跑"的那道闸。
            // 闸只拦自动档（打开页面、改一条东西、重新聚焦），不拦用户主动点的按钮。
            await withManualSync(() => reconcileAccount());
            await bindWorkspaceFromSettings();
            syncStatus.textContent = '状态：' + syncDetail();
            await refreshPending(true);       // 刚同步过：待传条数必须跟着重新统计（成功就该归零）
            await inspectRemote();
            toast('success', syncDetail());
        } catch (e) {
            failToast('同步未完成，仍有内容未上传。请稍后点击「立即同步」重试', e);
        } finally {
            syncBtn.disabled = false;
        }
    };
    btnRow.appendChild(syncBtn);
    // 低频维护动作收进「维护工具」，默认只露出最常用的「立即同步」。
    const maint = document.createElement('details');
    maint.className = 'ofai-quiet-fold';
    const maintSum = document.createElement('summary');
    maintSum.innerHTML = iconSvg('ellipsis', 16) + '<span>备份与维护</span>';
    const maintBody = document.createElement('div');
    maintBody.className = 'ofai-quiet-fold-body';
    maint.append(maintSum, maintBody);

    // 整份导出/导入：低频但重要的数据搬运，统一收进「存储与备份 → 备份与维护」。
    // 会话管理器底栏和「工作区与协作」页都不再各摆一遍，避免误点与重复入口。
    const exBtn = flatBtn(document.createElement('button'), '导出全部数据');
    exBtn.className = 'ofai-header-btn';
    exBtn.onclick = async () => {
        try {
            // 导出包含读正文、编码附件等异步步骤；等整份包真正构建并交付下载后才提示成功。
            await exportSessionBlob();
            toast('success', '已导出 .ofai 文件');
        } catch (e) {
            failToast('导出失败。', e);
        }
    };
    const imBtn = flatBtn(document.createElement('button'), '导入数据');
    imBtn.className = 'ofai-header-btn';
    imBtn.onclick = async () => {
        try {
            const imported = await importFromUserFile();
            if (imported && imported.preservedFiles && imported.preservedFiles.length) {
                toast('warning', '已导入，但保留了本机 ' + imported.preservedFiles.length
                    + ' 个同名文件，旧备份里的同名版本未覆盖本机；详情见日志。');
            } else if (imported) {
                toast('success', '已导入，重新打开设置即可看到新数据');
            }
        } catch (e) {
            failToast('导入失败：选择本工具导出的 .ofai 数据。', e);
        }
    };
    maintBody.append(exBtn, imBtn);

    // 「一致性检查」：给一份**可核对**的报告 —— 本机多少条、服务器多少条、指纹各是多少、
    // 逐类写「本机 N ↔ 服务器 M」，并写清判据。用户被"显示已同步、其实本地什么都没有"坑过，
    // 所以这个按钮的产出不是"我做了同步"，而是"我核对了什么、结果是两边各有多少"。
    const checkBtn = flatBtn(document.createElement('button'), '检查是否一致');
    checkBtn.className = 'ofai-header-btn';
    checkBtn.onclick = async () => {
        checkBtn.disabled = true;
        backDesc.textContent = '正在逐条核对…';
        try {
            const { selfCheckAccountSync } = await import('../src/account-sync.js');
            const rep = await selfCheckAccountSync();
            syncStatus.textContent = '状态：' + syncDetail();
            showSelfCheckReport(rep);
            await inspectRemote();
        } catch (e) {
            backDesc.textContent = '自检未完成';
            failToast('一致性检查未完成。请重新点击「一致性检查」', e);
        } finally {
            checkBtn.disabled = false;
        }
    };
    maintBody.appendChild(checkBtn);

    // 「一次性迁移」：把本机全部数据一次性写成新版的多文件，并**覆盖**服务器上的其它客户端。
    // 为什么必须单独给一个按钮：普通同步有"本机比远端少就别写"的安全闸门（防止把对端抹掉），
    // 而这次是用户明确要求的"以我这台为准"。所以它绕开闸门、全量上传，并在日志里写明覆盖了远端。
    const migBtn = flatBtn(document.createElement('button'), '重传全部内容');
    migBtn.className = 'ofai-header-btn';
    migBtn.onclick = () => {
        showConfirm('将本机的全部内容重新上传到服务器（仅执行一次）。'
            + '\\\\n\\\\n注意：1）会覆盖服务器上来自其他地方的内容；'
            + '3）本机已删除的内容可能短暂出现在其他设备上。'
            + '\\n\\n开始重传？', async () => {
            migBtn.disabled = true;
            try {
                const { forceEntityMigration } = await import('../src/account-sync.js');
                const r = await forceEntityMigration();
                syncStatus.textContent = '状态：' + syncDetail();
                if (r.ok) {
                    toast('success', '迁移完成：' + r.uploaded + ' 个条目 / ' + formatBytes(r.uploadedBytes));
                    await inspectRemote();
                } else {
                    failToast('部分内容未迁移，服务器清单未写入。重试。',
                        new Error((r.failedNames || []).join('；') || r.error || ('失败 ' + r.failed + ' 个')));
                }
            } catch (e) {
                failToast('重传未完成，服务器清单未写入。请重新执行「重传全部内容」', e);
            } finally {
                migBtn.disabled = false;
            }
        });
    };
    maintBody.appendChild(migBtn);

    const delBtn = flatBtn(document.createElement('button'), '清空服务器副本');
    delBtn.className = 'ofai-header-btn';
    delBtn.style.color = '#f44336';
    delBtn.onclick = () => {
        showConfirm('清空服务器副本？本机内容不受影响。'
            + '若「服务器漫游」仍处于开启状态，下次同步时会再次上传。', async () => {
            delBtn.disabled = true;
            try {
                const { deleteAccountBackup } = await import('../src/account-sync.js');
                const r = await deleteAccountBackup();
                syncStatus.textContent = '状态：' + syncDetail();
                paintBackup(r.info);
                if (r.ok) toast('success', '服务器上的备份已删除，本机内容不受影响');
                else failToast('部分备份未能删除，仍留在服务器上。未删除项可在「详情」查看', new Error((r.results || []).map((x) => x.name + '=' + x.status).join(' ')));
            } catch (e) {
                failToast('备份未全部删除。再次点击「清空服务器副本」。', e);
            } finally {
                delBtn.disabled = false;
            }
        });
    };
    maintBody.appendChild(delBtn);
    btnRow.appendChild(maint);
    storeSection.appendChild(btnRow);
    paneOf.store.appendChild(storeSection);

    // 面板先画出来，服务端 / 本机占用在后台问，回来再填 —— 不让网络请求卡住设置面板
    setTimeout(() => {
        inspectRemote();
        refreshStorageInfo().then(paintLocal).catch(() => {});
        // 待上传条数同样在后台算（它要读一次服务器清单 + 把本机实体哈希一遍）。
        // ⚠️ 它**不受备份开关影响**：开关关着时这里的数字仍然是真实值（这正是 §7 要的）。
        refreshPending(false);
    }, 0);

    const resetSection = document.createElement('div');
    resetSection.className = 'ofai-setting-section';
    const resetRow = document.createElement('div');
    resetRow.className = 'ofai-setting-row';
    resetRow.innerHTML = '<div><div class="ofai-setting-label">重置插件设置</div>'
        + '<div class="ofai-setting-desc">只恢复设置；工作区文件、会话和备份都不受影响。</div></div>';
    const resetBtn = document.createElement('button');
    resetBtn.className = 'ofai-header-btn';
    resetBtn.textContent = '恢复默认设置';
    resetBtn.style.color = '#f44336';
    resetBtn.onclick = () => {
        showConfirm('将所有设置恢复为默认值？当前工作区的权限也会恢复默认。工作区文件和对话不受影响。此操作不可撤销。', () => {
            // 告诉退化闸"这次是用户自己要清空"，否则它会拦下来（这是它的本职）
            OFAI.settingsResetIntent = true;
            // 仅本地缓存的 DeepSeek 密钥也是插件设置；重置不能留下旧密钥继续生效。
            const localKeyCleared = writeLocalDeepSeekKey('');
            OFAI.settings = {
                ...DEFAULT_SETTINGS,
                searchProviders: [],
                scriptRuntimes: [...(DEFAULT_SETTINGS.scriptRuntimes || [])],
                autoApplyRegions: { ...DEFAULT_SETTINGS.autoApplyRegions },
                wsPolicyTemplate: {
                    ...DEFAULT_WS_POLICY,
                    allowGlobals: [...(DEFAULT_WS_POLICY.allowGlobals || [])],
                },
            };
            applyChromePrefsFromSettings();
            saveSettings();
            OFAI.settingsResetIntent = false;
            // 权限存在工作区文件里，不跟着 OFAI.settings 一起重置，这里补一刀
            import('../src/persist.js')
                .then((m) => m.resetWsPolicyFileToTemplate())
                .catch((e) => failToast('工作区权限未恢复默认。在「工作区权限」中检查各项权限。', e))
                .finally(() => {
                    closeModal(false, { route: true });
                    showSettings({ fromRoute: true });
                    applyDarkMode();
                    adjustLayout();
                });
            if (localKeyCleared.ok) toast('success', '已恢复默认设置');
            else toast('warning', '设置已恢复，但仅本地缓存的 DeepSeek 密钥未能清除，请手动清空');
        });
    };
    resetRow.appendChild(resetBtn);
    resetSection.appendChild(resetRow);
    paneOf.store.appendChild(resetSection);

    // 关于 / 版权：版本号从 manifest.json 现读，避免和发布信息写歪两处。
    // 真正要给人看的那些（会连哪些地址、会不会收数据、版权与许可）在**独立的关于页**里
    // （见 ui/about.js）：这一行只留一句提示 + 一个入口。理由是那几条内容比较长，塞进设置
    // 面板会把这一页顶得很长，而社区规范要求的是"醒目位置"，一个能点开的独立页面更合适。
    const aboutSection = document.createElement('div');
    aboutSection.className = 'ofai-setting-section';
    aboutSection.innerHTML = '<div class="ofai-setting-section-title">关于</div>';
    const aboutRow = document.createElement('div');
    aboutRow.className = 'ofai-setting-row';
    aboutRow.innerHTML = '<div style="flex:1 1 auto">'
        + '<div class="ofai-setting-label">酒保 <span class="ofai-about-ver"></span></div>'
        + '</div>';
    const aboutBtn = document.createElement('button');
    aboutBtn.type = 'button';
    aboutBtn.className = 'ofai-header-btn';
    aboutBtn.textContent = '打开关于页';
    aboutBtn.onclick = () => {
        import('./about.js')
            .then((m) => m.openAbout())
            .catch((e) => failToast('关于页未能打开。关闭设置后重新打开；若仍失败，请刷新页面。', e));
    };
    aboutRow.appendChild(aboutBtn);
    aboutSection.appendChild(aboutRow);

    // ── 模板（EJS）：我们多出来的那套名字怎么用 ──────────────────────────────
    // 口径（用户第四次点名）：这里**不再是**"什么是 EJS、有什么风险"那一套 ——
    // 那是「提示词模板」这个扩展自己的说明该管的事，用户装它的时候就看过了。
    // 这一节要回答的是用户真正会卡住的那个问题：**"我想引用工作区名 / 某个文件的
    // 第 3 到 12 行，到底该怎么写"**。所以正文是"你想干什么 + 一行可以直接抄的写法"。
    //
    // 文案一个字都不在这文件里写死：全部来自 ejs-support.js 的 EJS_TEMPLATE_GUIDE_*，
    // 与 ofaiTemplateScope() 的键同一份清单 —— 以后谁加了接口却忘了写文档，测试台直接红。
    // 这里是**说明书**，不是状态显示 —— 不判断装没装（装了没装都能读这一段）；
    // 各字段旁边那行「已启用 EJS」才是状态显示（见 ui/settings-agents.js）。
    //
    // 呈现（用户口径：以前那段"描述 → 代码"挤在一行里，"太不规整了"）：
    // 这一节画成**两列表格** —— 一行一条，左"你想干什么"、右"写法"，代码单独占一格。
    // 结构由 ejs-support.js 的 ejsTemplateGuideHtml() 一处决定（含测试台定位用的 data 属性），
    // 这里只负责把它塞进面板。表格的观感（等宽字体、底色、深浅两套、长代码换行）
    // 全在 ui/styles.css 里按 ofai-* 类名给 —— 这里**不写任何内联颜色**。
    // 代码格是一个 `div`，**不是** <code>/<pre>：酒馆自己的 CSS 会给那两个标签上主题底色，
    // 浅色卡片上会压出一块深蓝（这一节为了这件事返工过三次）。
    const ejsRow = document.createElement('div');
    ejsRow.className = 'ofai-setting-row';
    // 这一段是**查阅表**，不是开关：整块收进 <details>，默认折起来。
    // 铺开时它有两屏长，一眼看过去像设置面板被塞了一份说明书。
    ejsRow.innerHTML = '<div>'
        + '<div class="ofai-setting-label">模板可用变量</div>'
        + '<details class="ofai-ejs-fold">'
        + '<summary>查看语法速查</summary>'
        + '<div class="ofai-setting-desc ofai-ejs-guide">'
        + ejsTemplateGuideHtml()
        + '</div></details>'
        + '</div>';
    aboutSection.appendChild(ejsRow);

    paneOf.about.appendChild(aboutSection);
    // 关于页提前建好放在内存里（不挂进文档）：真点下去时只剩 appendChild + 一帧样式，
    // 按下去那一帧就看得见。否则要先等一次模块加载 —— 实测那是 130ms 的空窗。
    // 建不出来也不影响使用：点的时候会现建一份。
    setTimeout(() => {
        import('./about.js')
            .then((m) => { try { m.primeAbout(); } catch { /* 忽略 */ } })
            .catch(() => { /* 取不回来就点的时候现取 */ });
    }, 400);
    try {
        const manUrl = new URL('../manifest.json', import.meta.url).href;
        fetch(manUrl, { cache: 'no-store' }).then((r) => r.json()).then((m) => {
            const ver = aboutRow.querySelector('.ofai-about-ver');
            if (ver && m && m.version) ver.textContent = 'v' + m.version;
            // 仓库地址不在这里显示 —— 它跟着版权/披露那一套进了独立关于页（ui/about.js），
            // 两处都显示等于两处都要维护，而这类信息最容易写歪。
        }).catch(() => {});
    } catch { /* 非模块环境（测试桩）忽略 */ }

    // 面板是一边开关一边建的：goCat() 早就在建之前跑过一次，那时各页还是空的，
    // 所以这里所有页再收一次卡（幂等，只为补上第一次没赶上趟的那些行）。
    Object.values(paneOf).forEach(ensureCards);
    quietifySettings(modal, paneOf, CATS);

    modal.onclick = (e) => { if (e.target === modal) closeModal(); };
    mountInputShield(modal);
    pinModalToVisualViewport(modal);

    /* ── 「跳到这一节来」 ─────────────────────────────────────────────────
       正文里的设置链接点进来要落在具体那一节上，不能只是把面板打开在默认页。
       规则（从硬到软）：
         ① section 正好是分类 id / 分类名 → 切到那一页；
         ② 否则在每一节的标题、每一行的标签里找最像的（连续相同字 ≥3 才算命中），
            切到它所在的页，滚过去并闪一下；
         ③ 还找不到就拿 hl 再找一遍 —— AI 常把节名写得比界面标题长，词反而更准；
         ④ 都没有就停在默认页，不假装跳到了。
    */
    const normText = (s) => String(s || '').replace(/[\s·_\-—/「」【】()（）:：,，.。?？]+/g, '').toLowerCase();
    const lcsLen = (a, b) => {
        if (!a || !b) return 0;
        let best = 0;
        const row = new Array(b.length + 1).fill(0);
        for (let i = 1; i <= a.length; i++) {
            let diag = 0;
            for (let j = 1; j <= b.length; j++) {
                const carry = row[j];
                row[j] = a[i - 1] === b[j - 1] ? diag + 1 : 0;
                if (row[j] > best) best = row[j];
                diag = carry;
            }
        }
        return best;
    };
    const flashSetTarget = (el) => {
        if (!el) return;
        el.classList.add('ofai-set-target');
        setTimeout(() => el.classList.remove('ofai-set-target'), 2600);
    };
    const scrollPaneTo = (pane, el) => {
        if (!pane || !el) return;
        try {
            const top = el.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop - 56;
            pane.scrollTop = Math.max(0, top);
        } catch { /* 量不出来就只高亮 */ }
    };
    const findSettingsText = (needle) => {
        const want = normText(needle);
        if (want.length < 2) return null;
        let best = null;
        for (const [cid, meta] of catMeta) {
            ensureCards(meta.pane);
            const secs = meta.pane.querySelectorAll(':scope > .ofai-setting-section');
            for (const sec of secs) {
                const titleEl2 = sec.querySelector(':scope > .ofai-setting-section-title');
                const cands = [{ el: sec, text: (titleEl2 && titleEl2.textContent) || '', bonus: 2 }];
                sec.querySelectorAll('.ofai-setting-row').forEach((r) => {
                    const lab = r.querySelector('.ofai-setting-label');
                    cands.push({ el: r, text: (lab && (lab.textContent + ' ' + (lab.dataset.ofaiAlias || ''))) || r.textContent || '', bonus: 0 });
                });
                for (const c of cands) {
                    const t = normText(String(c.text).slice(0, 160));
                    const hitLen = lcsLen(want, t);
                    if (hitLen < 3) continue;
                    const score = hitLen + c.bonus;
                    if (!best || score > best.score) best = { pane: cid, el: c.el, score };
                }
            }
        }
        return best;
    };
    navigateSettings = (section, hl) => {
        const want = normText(section);
        const cat = want
            ? (CATS.find((c) => normText(c.id) === want)
                || CATS.find((c) => { const t = normText(c.title); return t === want || (t.length >= 2 && want.includes(t)); }))
            : null;
        let hit = want ? findSettingsText(section) : null;
        if (!hit && hl) hit = findSettingsText(hl);
        if (hit) {
            goCat(hit.pane);
            ensureCards(paneOf[hit.pane]);
            const row = hit.el.classList.contains('ofai-setting-section')
                ? (hit.el.querySelector(':scope > .ofai-setting-section-title') || hit.el)
                : hit.el;
            scrollPaneTo(paneOf[hit.pane], row);
            flashSetTarget(row);
            return true;
        }
        if (cat) { goCat(cat.id); return true; }
        return false;
    };

    settingsRouteApi = {
        modal,
        go: (id, goOpts = {}) => goCat(id, goOpts),
        close: () => closeModal(true, { route: true }),
    };
    // 到这里这一版 DOM 才算定稿（行齐了、卡片收了、位置钉了）：交给 tick 去等样式就绪再放。
    built = true;
    requestAnimationFrame(tick);

    // 触发点之一（另一个在 index.js 的 init()）：权限界面被打开时也问一次要不要提醒。
    // 覆盖的是"先装酒保、后来才装提示词模板"这种顺序 —— 那种用户启动时那个扩展还不在，
    // init() 那一次不会弹，只有走到这里才有机会。
    // 不 await：它是压在设置面板上面的独立小窗（z-index 100001 > 100000），
    // 等它关掉才把面板显示出来，反而会让"点了设置没反应"。
    maybeShowEjsNotice().catch(() => { /* 提醒失败不该影响设置面板 */ });
}

let ephemeralWarned = false;

/**
 * 「提示词模板」一次性提醒的弹窗（只建 DOM，判据与标记都在 ejs-support.js）。
 *
 * 观感完全复用现成那套 `ofai-confirm-*`（跟自检报告、隐私模式提醒同一件衣服），不新造一套：
 * 用户已经把"这种灰底小框 = 插件在跟你交代一件事"认下来了，换个样子反而要重新学。
 * **一个酒馆原生类名、一个 `var(--SmartTheme*)` 都不用**（见下面箱子的注释）：
 * 借了就会被酒馆主题牵着走 —— 深蓝底、圆角形状都跟面板其它部分不是一套，用户一眼看出"这不是它"。
 *
 * 只有一个按钮：这不是二选一的问题，也没有"取消"这个语义 —— 事实说清楚、点掉即可。
 * 关闭入口收口成一个（那个按钮 / 点遮罩），**标记就在这一个函数里落** ——
 * 漏掉任何一个入口，都会出现"关掉了却下次还弹"，那种弹窗比不弹更招人烦。
 */
export function showEjsNoticeModal(opts = {}) {
    const existing = document.getElementById('ofai-ejs-notice-modal');
    if (existing) existing.remove();
    const modal = document.createElement('div');
    modal.className = 'ofai-confirm-modal';
    modal.id = 'ofai-ejs-notice-modal';
    const closeModal = () => {
        modal.remove();
        restoreTavernFocusIfDesktop();
        try { if (typeof opts.onClose === 'function') opts.onClose(); } catch { /* 记标记失败不该让弹窗关不掉 */ }
    };
    // 这里**不写任何内联背景/边框/颜色**：箱子的外观（深色 #1a1a1a / 浅色 #fff）全部由
    // styles.css 的 .ofai-confirm-box 与 body.ofai-light 那条覆盖决定。内联写一份就等于
    // 在样式表之外多出第二个"真相"，浅色档会漏掉，而测试台正是取这里的计算值当判据。
    const box = document.createElement('div');
    box.className = 'ofai-confirm-box';
    // 反向控制 `__ofaiEjsNoticeNativeStyle`（**只有测试台会设置**，生产永不设置）：
    // 故意借一个酒馆原生类名穿在身上，用来证明测试台里那条"一个原生类名都没有"的断言
    // 真的在盯类名，而不是在盯"有没有弹窗"。这一支不抛错，只是把类名加上去。
    if (globalThis.__ofaiEjsNoticeNativeStyle === true) box.className += ' menu_button';
    box.style.maxWidth = '640px';
    box.style.width = '92vw';

    const title = document.createElement('div');
    title.className = 'ofai-confirm-text';
    title.style.fontWeight = '600';
    title.textContent = String(opts.title || '');

    // 正文用 div + pre-wrap：这条提醒是一份**清单**（哪些地方会、哪些不受影响），
    // 换行本身就是信息的一部分，让它按写的样子显示（跟自检报告同一处理）。
    //
    // 为什么**不是** `<pre>`（这里踩过一次，用户连着三次说"依然不是自定义样式"）：
    // 酒馆自己的 CSS 会给 `pre` 单独上一层主题底色。我们原来只覆盖了 `color`、没覆盖
    // `background`，于是卡片是我们自己的白、正文那块却是酒馆的深蓝 —— 一张卡片两套配色。
    // 结论：**用 `pre` 就等于把这块的外观交给酒馆主题**，所以连标签都不借它的。
    // `div` 没有 UA 默认底色，也没有任何主题会挑它染色；等宽字体改成样式表里给
    // （字体不是"外观由谁定"的要害，颜色/底色/边框才是）。
    // 反向控制 `__ofaiEjsNoticePreBody`（**只有测试台会设置**，生产永不设置）：让正文重新用回 `<pre>`，
    // 忠实装回"把这块外观交给酒馆主题"的那种世界 —— 测试台里"整棵子树没有 pre/code/blockquote"
    // 和"正文底色是透明"这两条必须因此变红（证明它们真的在盯，而不是在盯"有没有弹窗"）。
    // 这一支不抛错，只换标签名，行为（pre-wrap / 滚动 / 文字）一字不改。
    //
    // 写法上**只建一次节点**（用 ?: 二选一），不写"先建 div、再赋值换成 pre"那种交换。
    // 这里实测踩过一次：交换写法下（`let body = div; body.className = ...; body = pre;`）
    // 取回来的 `pre` 上类名是空的 —— 同一段代码直接手敲一遍却又正常，反复几轮都没定位到稳定成因。
    // 反正"一次建完"既没有这个不确定性，读起来也一眼看得清谁拿到类名，就这么写。
    const body = document.createElement(globalThis.__ofaiEjsNoticePreBody === true ? 'pre' : 'div');
    body.className = 'ofai-confirm-body';
    body.style.whiteSpace = 'pre-wrap';
    body.style.maxHeight = '60vh';
    body.style.overflow = 'auto';
    body.style.textAlign = 'left';
    body.style.font = '12px/1.6 ui-monospace, Consolas, monospace';
    body.style.margin = '8px 0 0';
    body.textContent = String(opts.detail || '');

    const btns = document.createElement('div');
    btns.className = 'ofai-confirm-btns';
    const okBtn = document.createElement('button');
    okBtn.className = 'ofai-confirm-yes';
    // 文案是「不再提醒」而不是「知道了」：这个按钮本来就**会**写标记、以后不再弹，
    // 「知道了」只说了"我看过了"，没说"以后不会再出现"，用户会以为下次还有机会再看一遍。
    okBtn.textContent = '不再提醒';
    okBtn.onclick = () => closeModal();
    btns.appendChild(okBtn);
    box.appendChild(title);
    box.appendChild(body);
    box.appendChild(btns);
    modal.appendChild(box);
    modal.onclick = (e) => { if (e.target === modal) closeModal(); };
    document.body.appendChild(modal);
    mountInputShield(modal);
    pinModalToVisualViewport(modal);
    return modal;
}

/**
 * 「当前工作区权限」那一节里的常驻说明（弹窗关掉之后唯一还看得见的那一句）。
 *
 * 为什么要有它：一次性弹窗按设计只出现一次，可"两个扩展同时在场会多出后果"是个**持续成立**的
 * 状态（多出来的两个求值点、其中协作偏好 AI 自己能改、酒保数据会交给「提示词模板」）——
 * 用户三个月后回来翻权限，仍然应该能在这里看到它，而不是"当时弹过一次，现在哪儿都没有"。
 * 文案直接引用 ejs-support.js 的那**同一个**常量（跟弹窗正文同源），不在这里再抄一份。
 *
 * 没装那个扩展时返回 null（调用方跳过）：没有的东西不用提醒。
 */
export function buildEjsNoticeLine() {
    if (!ejsAvailable()) return null;
    const line = document.createElement('div');
    line.className = 'ofai-setting-desc ofai-ejs-notice-line';
    line.textContent = EJS_NOTICE_LINE;
    return line;
}

/**
 * 「当前工作区是谁」+「所有工作区（id + 名字）」那一块。
 *
 * 用户口径（第 4 条）："顺带让用户在设置里还能看到当前工作区 id 之类的。"
 *
 * 为什么这件事非做不可：模板里凡是读/写工作区的接口，第一个参数**必须写目标**
 * （不写直接报错），而**推荐写 id** —— 只有 id 在工作区改名之后仍然有效。
 * 于是"我去哪儿抄这个 id"必须有答案，而且是**看得见、能复制**的答案，不能让用户自己去
 * 日志或存储里挖。id 用等宽字体单独占一行，就是为了让它可以被整段选中复制。
 *
 * 为什么顺带把"所有工作区"也列在这里（可展开，默认收着）：写模板时要的往往是**别的**
 * 工作区（比如"把这个工作区的内容写到那个工作区去"），只给当前这个的 id 等于只解决一半。
 * 数据源用 persist.listWorkspaces()（与 `ofai.workspaces()` 同一个口），不另造一份清单。
 *
 * 样式一律用我们自己的 `ofai-` 类名（不借酒馆原生类名），深浅两套在 styles.css 里。
 */
export function buildWorkspaceIdBlock() {
    const box = document.createElement('div');
    box.className = 'ofai-wsid';

    const curId = String(OFAI.currentWorkspaceId || '');
    const curName = String(OFAI.currentWorkspaceName || '');

    const head = document.createElement('div');
    head.className = 'ofai-wsid-head';
    head.textContent = '当前工作区：' + (curName || '尚未新建');
    box.appendChild(head);

    // 没有工作区时不要留一行"（还没有工作区 id）"——刚才那行已经说了还没有，再说一遍就是噪音。
    const idLine = document.createElement('div');
    idLine.className = 'ofai-wsid-id';
    idLine.textContent = curId || '';
    if (!curId) idLine.style.display = 'none';
    box.appendChild(idLine);

    const hint = document.createElement('div');
    hint.className = 'ofai-setting-desc';
    hint.textContent = curId
        ? '在提示词模板里指定工作区时用这个 id，工作区改名后依然有效。'
        : '新建工作区后，这里会显示它的 id。';
    box.appendChild(hint);

    // 所有工作区：默认收起。列表是**异步**填的（要读存储），所以先建好壳、再往里塞行。
    const det = document.createElement('details');
    det.className = 'ofai-wsid-all';
    const sum = document.createElement('summary');
        sum.textContent = '所有工作区';
    det.appendChild(sum);
    const list = document.createElement('div');
    list.className = 'ofai-wsid-list';
    list.setAttribute('data-ofai-wsid-list', 'pending');
    det.appendChild(list);
    box.appendChild(det);

    listWorkspaces().then((all) => {
        const rows = (Array.isArray(all) ? all : []).filter((w) => w && w.id);
        list.setAttribute('data-ofai-wsid-list', String(rows.length));
        if (!rows.length) {
            const empty = document.createElement('div');
            empty.className = 'ofai-setting-desc';
            empty.textContent = '暂无工作区。';
            list.appendChild(empty);
            return;
        }
        rows.forEach((w) => {
            const row = document.createElement('div');
            row.className = 'ofai-wsid-row'
                + (String(w.id) === curId ? ' ofai-wsid-row-current' : '');
            row.setAttribute('data-ofai-wsid', String(w.id));
            const nm = document.createElement('div');
            nm.className = 'ofai-wsid-name';
            nm.textContent = String(w.name || '未命名') + (String(w.id) === curId ? '（当前）' : '');
            const idv = document.createElement('div');
            idv.className = 'ofai-wsid-id';
            idv.textContent = String(w.id);
            row.appendChild(nm);
            row.appendChild(idv);
            list.appendChild(row);
        });
    }).catch((e) => {
        // 读不出来就说读不出来（不摆一份空列表冒充"你没有工作区"）。
        list.setAttribute('data-ofai-wsid-list', 'error');
        const err = document.createElement('div');
        err.className = 'ofai-setting-desc';
        err.textContent = '工作区清单读取失败：' + ((e && e.message) || e);
        list.appendChild(err);
    });

    return box;
}

/**
 * 隐私模式提醒。
 *
 * 只在两个条件**同时**成立时弹一次：「扩展检测到重启即丢」（浏览器不给本机存储）
 * 且「服务端备份被关掉了」—— 这时候用户的数据是真的没有任何副本。
 * 两个都不要的用户，意图就是不留任何文件，那就随他去，不打扰。
 * 每个标签页会话最多问一次：不写进设置里，免得问过一次就永远不再提。
 */
export async function maybeWarnEphemeralStorage() {
    try {
        if (!isEphemeralStorage()) return false;
        // 判据走 account-sync 自己的 `accountSyncEnabled()`（**按设备**，读本机 localStorage）。
        // 这里刻意不直接读 `OFAI.settings.accountSyncEnabled` —— 那是老版的账号级字段，
        // 现在只在"本机还没写过开关"时作为迁移回退值，直接读它会得出与真实状态不一致的结论。
        const { accountSyncEnabled } = await import('../src/account-sync.js');
        if (accountSyncEnabled()) return false;
        if (ephemeralWarned) return false;
        ephemeralWarned = true;
        try {
            if (sessionStorage.getItem('ofai_ephemeral_warned') === '1') return false;
            sessionStorage.setItem('ofai_ephemeral_warned', '1');
        } catch { /* 隐私模式下连 sessionStorage 都可能不给用，用内存标志兜住 */ }

        const existing = $('ofai-ephemeral-modal');
        if (existing) existing.remove();
        const modal = document.createElement('div');
        modal.className = 'ofai-confirm-modal';
        modal.id = 'ofai-ephemeral-modal';
        // 三个关闭入口（知道了 / 不用 / 点遮罩）收口成一个：关掉后光标还给酒馆那边。
        const closeModal = () => { modal.remove(); restoreTavernFocusIfDesktop(); };
        const box = document.createElement('div');
        box.className = 'ofai-confirm-box';
        const text = document.createElement('div');
        text.className = 'ofai-confirm-text';
        text.textContent = '当前浏览器不允许本机存储，刷新后将丢失工作区和对话。「服务器漫游」也未开启，这些内容没有副本。要开启服务器漫游吗？';
        const btns = document.createElement('div');
        btns.className = 'ofai-confirm-btns';
        const yes = document.createElement('button');
        yes.className = 'ofai-confirm-yes';
        yes.textContent = '打开备份';
        yes.onclick = async () => {
            closeModal();
            try {
                const { setAccountSyncEnabled } = await import('../src/account-sync.js');
                toast('info', '正在开启备份（先取回服务器备份，再上传本机内容）…');
                const r = await setAccountSyncEnabled(true);
                if (r && r.ok) toast('success', '备份已开启，本机内容已上传。');
                else if (r && r.enabled) failToast(r.error || '备份已开启，首次上传失败，稍后将自动重试。');
                else failToast((r && r.error) || '备份未开启。请前往设置 →「存储与备份」手动开启。');
            } catch (e) {
                failToast('备份未开启。请前往设置 →「存储与备份」手动开启。', e);
            }
        };
        const no = document.createElement('button');
        no.className = 'ofai-confirm-no';
        no.textContent = '不用，我知道会丢';
        no.onclick = () => closeModal();
        btns.appendChild(yes);
        btns.appendChild(no);
        box.appendChild(text);
        box.appendChild(btns);
        modal.appendChild(box);
        modal.onclick = (e) => { if (e.target === modal) closeModal(); };
        document.body.appendChild(modal);
        mountInputShield(modal);
        pinModalToVisualViewport(modal);
        return true;
    } catch {
        return false;
    }
}
