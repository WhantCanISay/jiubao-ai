import { OFAI, addConfirmToken } from '../src/state.js';
import { $, adjustLayout, syncMobileViewport } from './dom.js';
import { addLog, setStatus, setVisibleRunStatus } from './log.js';
import { iconEl, iconSvg } from './icons.js';

const OTHER_VALUE = '__ofai_other__';
const OTHER_LABEL = '其他';

// 模型爱写的中文/近义 type 别名，先归一化成标准三种
const TYPE_ALIASES = {
    '文本': 'text', '多行文本': 'text', '文字': 'text', '填空': 'text', '输入': 'text',
    '单选': 'choice', '选择': 'choice', '选择题': 'choice', '单选框': 'choice', '下拉': 'choice',
    '多选': 'choice', '多选题': 'choice', '复选': 'choice', '复选框': 'choice',
    '确认': 'confirm', '是/否': 'confirm', '是否': 'confirm', '判断': 'confirm',
    // 密钥题：值由用户亲自填，插件就地写进酒馆密钥库，绝不回传给模型
    '密钥': 'secret', '密码': 'secret', 'api密钥': 'secret', 'apikey': 'secret',
    'api_key': 'secret', 'secret': 'secret', 'password': 'secret', '令牌': 'secret',
};

let askKeyHandler = null;
let askCollapsed = false;

function placeHostInSidebar(host, sidebar) {
    const inputArea = sidebar.querySelector(':scope > .ofai-input-area');
    if (host.parentNode === sidebar && (!inputArea || host.nextElementSibling === inputArea)) return;
    if (inputArea && inputArea.parentNode === sidebar) {
        sidebar.insertBefore(host, inputArea);
        return;
    }
    if (host.parentNode !== sidebar) sidebar.appendChild(host);
}

function ensureAskHost() {
    const sidebar = $('ofai-sidebar');
    if (!sidebar) return null;
    let host = sidebar.querySelector(':scope > #ofai-ask-host') || $('ofai-ask-host');
    if (!host) {
        host = document.createElement('div');
        host.id = 'ofai-ask-host';
        host.className = 'ofai-ask-host';
    }
    host.classList.add('ofai-ask-host');
    placeHostInSidebar(host, sidebar);
    return host;
}

async function ensureSidebarOpen() {
    if (OFAI.sidebarOpen && $('ofai-sidebar')) return;
    try {
        const { createSidebar } = await import('./sidebar.js');
        if (!$('ofai-sidebar')) createSidebar();
        if (!OFAI.sidebarOpen) {
            OFAI.sidebarOpen = true;
            adjustLayout();
        }
    } catch { /* ignore */ }
}

function isOtherLabel(s) {
    const t = String(s || '').trim();
    if (!t) return false;
    return /^other\b/i.test(t) || t === '其他' || t.startsWith('其他') || t.startsWith('Other');
}

function emptyAnswer() {
    return { skipped: false, selected: [], otherSelected: false, otherText: '', text: '' };
}

function flagTrue(v) {
    return v === true || v === 1 || v === 'true' || v === '1';
}

function isMultipleQuestion(q) {
    const type = String(q.type || '').toLowerCase();
    return flagTrue(q.multiple) || flagTrue(q.allow_multiple) || flagTrue(q.multi)
        || type === 'multi' || type === 'multiple' || type === 'choices' || type === 'multiple_choice';
}

function normalizeQuestion(q, i) {
    const rawType0 = String(q.type == null ? '' : q.type).trim().toLowerCase();
    const rawType = TYPE_ALIASES[rawType0] || rawType0;
    const multiple = isMultipleQuestion(q) || rawType0 === '多选' || rawType0 === '多选题' || rawType0 === '复选' || rawType0 === '复选框';
    const rawChoices = Array.isArray(q.choices)
        ? q.choices.filter((c) => String(c == null ? '' : c).trim() !== '')
        : [];

    // 类型解析。要点：缺 type 时按「有没有选项」判断，绝不默认成 confirm，
    // 否则模型漏写一题的 type 就会把整份问卷拖成 是/否。
    let type;
    if (rawType === 'text' || rawType === 'textarea' || rawType === 'string' || rawType === 'input') {
        type = 'text';
    } else if (rawType === 'secret' || rawType === 'password') {
        type = 'secret';
    } else if (rawType === 'choice' || rawType === 'multi' || rawType === 'multiple'
        || rawType === 'choices' || rawType === 'multiple_choice' || rawType === 'radio' || rawType === 'select') {
        type = 'choice';
    } else if (rawType === 'confirm' || rawType === 'boolean' || rawType === 'bool'
        || rawType === 'yesno' || rawType === 'yes_no') {
        type = 'confirm';
    } else {
        // 缺 type 或认不出的 type：一律按有没有选项判断，不再原样保留
        type = rawChoices.length ? 'choice' : 'confirm';
    }

    // 声称是选择题却没有可用选项：退回确认题，避免出现无内容可勾的死题
    if (type === 'choice' && !rawChoices.length) {
        type = 'confirm';
    }

    let choices = [];
    let mergedDuplicates = 0;
    if (type === 'confirm') {
        choices = [
            { value: 'true', label: '是' },
            { value: 'false', label: '否' },
        ];
    } else if (type === 'choice') {
        choices = rawChoices.map((choice) => {
            const label = String(choice);
            if (isOtherLabel(label)) return { value: OTHER_VALUE, label: OTHER_LABEL };
            return { value: label, label };
        });
        // 去掉重复选项：模型常把「其他」写成好几条（其他 / 其他（请说明） /
        // Other…），归一后都是同一个 Other，不去重就会渲染出好几个「其他」
        // 输入框。
        // 普通选项按「完全相同」判定：大小写不同、多一个空格都算不同选项，
        // 插件不替用户判断"这两个大概是同一个"。保留第一次出现的位置。
        const seen = new Set();
        const uniq = [];
        choices.forEach((c) => {
            const key = c.value === OTHER_VALUE ? OTHER_VALUE : String(c.label);
            if (seen.has(key)) { mergedDuplicates += 1; return; }
            seen.add(key);
            uniq.push(c);
        });
        choices = uniq;
    }

    const hasOther = choices.some((c) => c.value === OTHER_VALUE);
    // 文本题和密钥题都没有选项，别给它们追加「其他」
    if (type !== 'text' && type !== 'secret' && !hasOther) {
        choices.push({ value: OTHER_VALUE, label: OTHER_LABEL });
    }

    return {
        id: String(q.id || ('q' + (i + 1))),
        prompt: q.prompt || q.question || '',
        type,
        multiple: type === 'choice' && multiple,
        mergedDuplicates,
        // 密钥题必须带名字：用户填的值会被写进酒馆密钥库的这个键上
        secretName: type === 'secret' ? String(q.name || q.key || q.secret || '').trim() : '',
        choices,
    };
}

function ensureAnswer(pending, q) {
    if (!pending.answers[q.id]) pending.answers[q.id] = emptyAnswer();
    return pending.answers[q.id];
}

function unbindAskKeys() {
    if (!askKeyHandler) return;
    document.removeEventListener('keydown', askKeyHandler, true);
    askKeyHandler = null;
}

function bindAskKeys() {
    unbindAskKeys();
    askKeyHandler = (e) => onAskKey(e);
    document.addEventListener('keydown', askKeyHandler, true);
}

function isChatComposer(el) {
    return !!(el && el.closest && el.closest('.ofai-input-box, .ofai-settings-modal, .ofai-diff-modal'));
}

function isAskField(el) {
    if (!el || !el.classList) return false;
    if (!el.closest || !el.closest('#ofai-ask-host')) return false;
    return el.classList.contains('ofai-ask-input') || el.classList.contains('ofai-ask-other-input')
        || el.tagName === 'TEXTAREA' || el.tagName === 'INPUT';
}

function onAskKey(e) {
    const pending = OFAI.pendingAsk;
    if (!pending) return;
    const host = $('ofai-ask-host');
    if (!host || !host.classList.contains('ofai-ask-open')) return;
    if (isChatComposer(e.target)) return;
    if (e.isComposing || e.keyCode === 229) return;

    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const inField = isAskField(e.target);
        const inCard = e.target && e.target.closest && e.target.closest('#ofai-ask-host');
        if (inField || inCard || e.target === document.body || (e.target && e.target.id === 'ofai-sidebar')) {
            e.preventDefault();
            e.stopPropagation();
            goNextOrSubmit();
        }
        return;
    }
    if (isAskField(e.target)) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'ArrowLeft') {
        e.preventDefault();
        goPage(-1);
        return;
    }
    if (e.key === 'ArrowRight') {
        e.preventDefault();
        goPage(1);
        return;
    }
    const letter = e.key && e.key.length === 1 ? e.key.toUpperCase() : '';
    if (letter >= 'A' && letter <= 'Z') selectByLetter(letter);
}

function selectByLetter(letter) {
    const pending = OFAI.pendingAsk;
    if (!pending) return;
    const q = pending.questions[pending.index];
    if (!q || q.type === 'text') return;
    const idx = letter.charCodeAt(0) - 65;
    const choice = q.choices[idx];
    if (!choice) return;
    toggleChoice(q, choice);
    paintPage();
}

function currentCard() {
    const host = $('ofai-ask-host');
    return host ? host.querySelector(':scope > .ofai-ask-card') : null;
}

// ---------------------------------------------------------------------------
// 手机端：卡片高度必须跟着"真实可见高度"算，不能用 CSS 的 50dvh。
// 键盘弹出时侧栏会按 visualViewport 缩短，但 dvh 不跟着键盘变，
// 于是卡片比侧栏还高，超出部分被侧栏的 overflow:hidden 裁掉 ——
// 正文区（含"其他"那个输入框）只剩一条缝，用户就以为输入框被挤没了。
// ---------------------------------------------------------------------------
const ASK_CARD_MIN_PX = 150;
// 卡片收缩的绝对下限：再挤也不能小于这个，否则正文区/底部按钮就没法用了。
// 132 差不多正好是「标题栏 + 底部按钮 + 内边距」吃掉的高度，正文区会被压成 0；
// 提到 168 之后，最窄也能给正文区留出两行选项的余地。
const ASK_CARD_FLOOR_PX = 168;
// 可见高度低于 ASK_DEGRADE_MAX_PX 时放弃"画面比例不变"，退回按视觉视口钉 + 收起上方面板；
// 再低于 ASK_NANO_MAX_PX 连卡片标题栏一起收，把像素全给问题和选项。
// 手机输入法（尤其带候选栏的中文输入法）能把可见高度压到 200px 出头，
// 而侧栏自己的头部+输入栏就占掉 170 左右，不让位的话正文区只能分到几十像素。
const ASK_DEGRADE_MAX_PX = 240;
const ASK_NANO_MAX_PX = 200;
let askVpBound = false;

function visibleViewportHeight() {
    const vv = (typeof window !== 'undefined') ? window.visualViewport : null;
    const h = (vv && vv.height) ? vv.height : ((typeof window !== 'undefined' && window.innerHeight) || 0);
    return Math.round(h) || 0;
}

function isMobileLayout() {
    if (typeof window === 'undefined' || !window.matchMedia) return false;
    return window.matchMedia('(max-width: 768px)').matches
        || window.matchMedia('(pointer: coarse)').matches;
}

/** 手机端问卷打开时：卡片悬在「可见视口」底边上，把底部输入栏整个盖住。
 *  侧栏在问卷打开期间不再随键盘缩短（见 dom.js），所以画面不会重排 —— 键盘只是把
 *  上半部分挤出可视区。卡片自己贴到键盘上沿，剩下的空间不够就往上让。
 *  返回本次几何，给 fitAskCardToViewport() 定量用。 */
function applyAskOverlayMode(card) {
    const host = card && card.parentElement;
    const sidebar = host && host.parentElement;
    const vv = (typeof window !== 'undefined') ? window.visualViewport : null;
    const layoutH = Math.round((typeof window !== 'undefined' && window.innerHeight) || 0);
    const visH = visibleViewportHeight() || layoutH;
    const mobile = isMobileLayout();
    // 可见高度太小（<240）就别再撑原比例了：退回"按视觉视口钉 + 收起上方面板"的老办法，
    // 至少卡片顶不被切掉。再小（<200）连卡片标题栏一起收，把像素全给问题和选项。
    const degrade = mobile && visH > 0 && visH < ASK_DEGRADE_MAX_PX;
    const nano = degrade && visH < ASK_NANO_MAX_PX;
    if (sidebar) {
        sidebar.classList.toggle('ofai-ask-tight', degrade);
        sidebar.classList.toggle('ofai-ask-tight-2', degrade);
        sidebar.classList.toggle('ofai-ask-nano', nano);
    }
    // 键盘（含候选栏）有多高 = 布局视口底边到可见视口底边的那一段
    const kb = (mobile && !degrade && vv && layoutH)
        ? Math.max(0, layoutH - Math.round((vv.offsetTop || 0) + visH))
        : 0;
    if (host) {
        host.classList.toggle('ofai-ask-overlay', mobile);
        host.style.setProperty('bottom', kb + 'px', 'important');
    }
    return { mobile, kb, visH, layoutH, degrade, nano };
}

function clearAskTightMode() {
    if (typeof document === 'undefined' || !document.getElementById) return;
    const sidebar = document.getElementById('ofai-sidebar');
    if (!sidebar) return;
    sidebar.classList.remove('ofai-ask-tight');
    sidebar.classList.remove('ofai-ask-tight-2');
    // 悬停定位也要撤掉，否则关掉问卷后那点 bottom 偏移会留在宿主上
    const host = document.getElementById('ofai-ask-host');
    if (host) {
        host.classList.remove('ofai-ask-overlay');
        host.style.removeProperty('bottom');
    }
}

/** 卡片能用多少高度 = 可见高度 − 侧栏里"不可压缩"的固定占用。
 *  只统计 flex-shrink:0 的兄弟节点：可伸缩的那些（对话区）会主动让位给问卷，
 *  把它们算进来会让剩余空间恒等于 0，卡片就永远只能拿到最小值。 */
function askCardRoom(card) {
    const visH = visibleViewportHeight();
    const host = card && card.parentElement;
    const sidebar = host && host.parentElement;
    if (!sidebar) return Math.max(ASK_CARD_MIN_PX, Math.round(visH * 0.5));
    // 覆盖模式下卡片是把底部输入栏盖住的，输入栏那点高度不算"被占用"
    const overlay = !!(host && host.classList && host.classList.contains('ofai-ask-overlay'));
    let fixed = 0;
    Array.prototype.forEach.call(sidebar.children, (child) => {
        if (child === host) return;
        if (overlay && child.classList && child.classList.contains('ofai-input-area')) return;
        if (!child.getClientRects().length) return;   // 隐藏的不占位
        let shrink = '1';
        try { shrink = window.getComputedStyle(child).flexShrink || '1'; } catch { shrink = '1'; }
        if (String(shrink) !== '0') return;           // 能让位的，不算固定占用
        fixed += child.getBoundingClientRect().height;
    });
    const sbH = Math.min(Math.round(sidebar.getBoundingClientRect().height) || visH, visH);
    // 问卷容器自己的上下内边距也要扣掉，否则卡片会顶出去一点点
    let hostPad = 0;
    try {
        const hcs = window.getComputedStyle(host);
        hostPad = (parseFloat(hcs.paddingTop) || 0) + (parseFloat(hcs.paddingBottom) || 0)
            + (parseFloat(hcs.borderTopWidth) || 0) + (parseFloat(hcs.borderBottomWidth) || 0);
    } catch { hostPad = 0; }
    return Math.max(ASK_CARD_MIN_PX, sbH - Math.round(fixed) - Math.round(hostPad) - 4);
}

/** 问题条什么时候不许 sticky。
 *  sticky 的问题是它能占满整块正文区：问题长一点、或者手机键盘把可见高度压到两三百
 *  像素之后，正文区就只剩它自己 —— 选项和"其他"输入框全被挤出去，连半行都看不见。
 *  规则：正在打字 / 手机紧空间 / 问题本身超过正文区四成，都退回普通排版，
 *  让它跟着内容一起滚走，把高度还给选项。 */
function syncPromptSticky(card, body) {
    const prompt = card.querySelector('.ofai-ask-page > .ofai-ask-prompt');
    if (!prompt || !body) {
        card.classList.remove('ofai-ask-prompt-static');
        return;
    }
    const bh = body.clientHeight || 0;
    const ph = Math.round(prompt.getBoundingClientRect().height) || 0;
    const typing = card.classList.contains('ofai-ask-typing');
    // 短问题照旧钉在顶上（翻选项时看得见题）；问题本身占到正文区四成以上就退回普通排版。
    // 正在打字时不走这条 —— 那时由 CSS 把问题条压成一行钉着，既让位又留个念想。
    card.classList.toggle('ofai-ask-prompt-static',
        !typing && bh > 0 && ph > Math.max(44, Math.round(bh * 0.4)));
}

export function fitAskCardToViewport(card) {
    const target = card || currentCard();
    if (!target) return;
    const body = target.querySelector(':scope > .ofai-ask-body');
    // 折叠状态交给 CSS，别让内联的 !important 把它撑开
    if (target.classList.contains('ofai-ask-collapsed')) {
        applyAskOverlayMode(target);
        target.style.removeProperty('max-height');
        if (body) body.style.removeProperty('min-height');
        return;
    }
    // 手机端先把卡片贴到可见视口底边（盖住输入栏），再按这个几何定量
    const overlay = applyAskOverlayMode(target);
    const roomRaw = askCardRoom(target);
    // 手机端上限：正常情况不超过画面一半（跟没弹键盘时一个比例）；无论何时都不超过
    // "真的看得见的高度"，否则卡片顶部会被裁掉 —— 那才是真正的"看不全"。
    const capView = Math.max(80, overlay.visH - 8);
    const capHalf = overlay.degrade ? capView : Math.round(overlay.layoutH * 0.5);
    const room = overlay.mobile
        ? Math.min(roomRaw, capHalf, capView)
        : roomRaw;
    target.style.setProperty('max-height', room + 'px', 'important');
    if (!body) return;
    // 正文区保底：先量「标题栏 + 底部按钮 + 内边距」实际吃掉多少，剩下的才归正文区。
    // 以前按 room*0.4 估算，估高的时候正文区就被压掉一截，输入框只露半行。
    const chromeH = Math.max(0, Math.round(
        target.getBoundingClientRect().height - body.getBoundingClientRect().height));
    const usable = Math.max(0, room - chromeH);
    const floor = Math.max(52, Math.min(140, Math.round(usable * 0.6)));
    body.style.setProperty('min-height', Math.min(usable, floor) + 'px', 'important');
    syncPromptSticky(target, body);
    shrinkUntilItFits(target);
}

// 算出来的高度不一定准（内外边距、边框、别的部件的实际高度都可能和估算不同）。
// 所以设完再量一次：只要卡片没完整落在侧栏里，就按溢出量收缩重设。
// 这样底部按钮不会被裁掉 —— 宁可正文区小一点，也不能让"下一题"点不到。
function shrinkUntilItFits(card) {
    const host = card.parentElement;
    const sidebar = host && host.parentElement;
    if (!sidebar || typeof card.getBoundingClientRect !== 'function') return;
    for (let i = 0; i < 4; i++) {
        const sr = sidebar.getBoundingClientRect();
        const cr = card.getBoundingClientRect();
        const over = Math.round(cr.bottom - sr.bottom);
        if (over <= 1) return;
        const cur = parseFloat(card.style.getPropertyValue('max-height'));
        const next = Math.round((Number.isFinite(cur) ? cur : cr.height) - over - 1);
        if (next < ASK_CARD_FLOOR_PX) {
            card.style.setProperty('max-height', ASK_CARD_FLOOR_PX + 'px', 'important');
            return;
        }
        card.style.setProperty('max-height', next + 'px', 'important');
    }
}

/** 键盘弹出/收起、旋转、切页之后：重算高度，并把正在输入的那个框滚进可见区。 */
export function onAskViewportChange() {
    const card = currentCard();
    if (!card) return;
    fitAskCardToViewport(card);
    const active = (typeof document !== 'undefined') ? document.activeElement : null;
    if (!active || !card.contains(active) || active === card) return;
    try { active.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch {
        // 老引擎没有 options 形式：退化成把正文区滚到输入框附近
        const body = card.querySelector(':scope > .ofai-ask-body');
        if (body && active.getBoundingClientRect && body.scrollTop != null) {
            const br = body.getBoundingClientRect();
            const ar = active.getBoundingClientRect();
            if (ar.bottom > br.bottom) body.scrollTop += ar.bottom - br.bottom;
            else if (ar.top < br.top) body.scrollTop -= br.top - ar.top;
        }
    }
}

// 侧栏的定位由 dom.js 在下一帧重算（它自己用了 rAF），
// 所以这里要"立刻算一次 + 下一帧再算一次"，否则会量到还没缩短的旧高度。
let askVpRaf = 0;

function scheduleAskViewportChange() {
    onAskViewportChange();
    if (askVpRaf) return;
    askVpRaf = requestAnimationFrame(() => {
        askVpRaf = 0;
        onAskViewportChange();
    });
}

function bindAskViewport() {
    if (askVpBound) return;
    askVpBound = true;
    const vv = (typeof window !== 'undefined') ? window.visualViewport : null;
    if (vv) {
        vv.addEventListener('resize', scheduleAskViewportChange);
        vv.addEventListener('scroll', scheduleAskViewportChange);
    }
    window.addEventListener('resize', scheduleAskViewportChange);
    window.addEventListener('orientationchange', scheduleAskViewportChange);
}

function unbindAskViewport() {
    clearAskTightMode();
    if (!askVpBound) return;
    askVpBound = false;
    if (askVpRaf) { try { cancelAnimationFrame(askVpRaf); } catch { /* ignore */ } askVpRaf = 0; }
    const vv = (typeof window !== 'undefined') ? window.visualViewport : null;
    if (vv) {
        vv.removeEventListener('resize', scheduleAskViewportChange);
        vv.removeEventListener('scroll', scheduleAskViewportChange);
    }
    window.removeEventListener('resize', scheduleAskViewportChange);
    window.removeEventListener('orientationchange', scheduleAskViewportChange);
}

function setAskCollapsed(on) {
    askCollapsed = !!on;
    const card = currentCard();
    if (!card) return;
    card.classList.toggle('ofai-ask-collapsed', askCollapsed);
    const btn = card.querySelector('.ofai-ask-collapse');
    if (btn) btn.title = askCollapsed ? '展开问卷' : '折叠问卷';
    fitAskCardToViewport(card);
}

function syncCurrentInputs() {
    const pending = OFAI.pendingAsk;
    if (!pending) return;
    const q = pending.questions[pending.index];
    if (!q) return;
    const a = ensureAnswer(pending, q);
    const card = currentCard();
    if (!card) return;
    const other = card.querySelector('.ofai-ask-other-input');
    if (other) a.otherText = other.value;
    const secret = card.querySelector('.ofai-ask-secret-input');
    if (secret) a.text = secret.value;
    const ta = card.querySelector('textarea.ofai-ask-input');
    if (ta) a.text = ta.value;
}

function goPage(delta) {
    const pending = OFAI.pendingAsk;
    if (!pending) return;
    syncCurrentInputs();
    const next = pending.index + delta;
    if (next < 0 || next >= pending.questions.length) return;
    pending.index = next;
    paintPage();
    try { currentCard()?.focus({ preventScroll: true }); } catch { /* ignore */ }
}

function goNextOrSubmit() {
    const pending = OFAI.pendingAsk;
    if (!pending) return;
    syncCurrentInputs();
    const a = ensureAnswer(pending, pending.questions[pending.index]);
    a.skipped = false;
    if (pending.index >= pending.questions.length - 1) {
        // submitAsk 现在是异步的（要先写密钥），失败要记日志而不是静默吞掉
        submitAsk().catch((e) => addLog('提交问卷失败', e.message || String(e)));
        return;
    }
    pending.index += 1;
    paintPage();
}

function skipCurrent() {
    const pending = OFAI.pendingAsk;
    if (!pending) return;
    const q = pending.questions[pending.index];
    pending.answers[q.id] = emptyAnswer();
    pending.answers[q.id].skipped = true;
    if (pending.index >= pending.questions.length - 1) {
        // submitAsk 现在是异步的（要先写密钥），失败要记日志而不是静默吞掉
        submitAsk().catch((e) => addLog('提交问卷失败', e.message || String(e)));
        return;
    }
    pending.index += 1;
    paintPage();
}

function toggleChoice(q, choice) {
    const pending = OFAI.pendingAsk;
    const a = ensureAnswer(pending, q);
    a.skipped = false;
    const isOther = choice.value === OTHER_VALUE;
    if (q.multiple) {
        if (isOther) {
            a.otherSelected = !a.otherSelected;
            if (!a.otherSelected) a.otherText = a.otherText || '';
            return;
        }
        const i = a.selected.indexOf(choice.value);
        if (i >= 0) a.selected.splice(i, 1);
        else a.selected.push(choice.value);
        return;
    }
    if (isOther) {
        a.selected = [];
        a.otherSelected = true;
        return;
    }
    a.otherSelected = false;
    a.selected = [choice.value];
}

function formatAnswer(q, a) {
    if (!a || a.skipped) return { skipped: true };
    // 密钥题绝不返回值：只回答"填了没有"。值由 submitAsk 就地写进密钥库。
    if (q.type === 'secret') {
        return { secret: true, name: q.secretName || '', filled: !!(a.text && String(a.text).length) };
    }
    if (q.type === 'text') return a.text || '';
    if (q.type === 'confirm') {
        if (a.otherSelected) return { other: a.otherText || '' };
        const v = a.selected[0];
        if (v === 'true') return true;
        if (v === 'false') return false;
        return v || '';
    }
    if (q.multiple) {
        const out = { selected: a.selected.slice() };
        if (a.otherSelected) out.other = a.otherText || '';
        return out;
    }
    if (a.otherSelected) {
        return a.otherText ? { other: a.otherText } : { other: '' };
    }
    return a.selected[0] || '';
}

function collectAnswers(pending) {
    const answers = {};
    (pending.questions || []).forEach((q) => {
        answers[q.id] = formatAnswer(q, pending.answers[q.id] || emptyAnswer());
    });
    return answers;
}

/** 用户选中的 value 在第几个选项（用来给出字母）。找不到返回 -1。 */
function choiceIndexOf(q, value) {
    const list = q.choices || [];
    for (let i = 0; i < list.length; i++) {
        if (list[i].value === value) return i;
    }
    return -1;
}

/**
 * 带字母的选项表。用户经常不点选项，而是在对话里说「我选 C」「选第二个」「那个其他的」，
 * 所以必须把「字母 → 选项文字」的对照随结果一起留在对话历史里，
 * 模型之后才能把用户的话对上号，而不是自己重新猜一遍。
 */
function buildAnswerSheet(pending) {
    const sheet = [];
    (pending.questions || []).forEach((q) => {
        const row = {
            id: q.id,
            prompt: q.prompt || '',
            type: q.type === 'text' ? '文本'
                : (q.type === 'secret' ? '密钥'
                    : (q.type === 'confirm' ? '是/否' : (q.multiple ? '多选' : '单选'))),
        };
        if (q.type !== 'text' && q.type !== 'secret') {
            row.options = (q.choices || []).map((c, i) => letterFor(i) + '. ' + c.label);
        }
        if (q.type === 'secret') row.secret_name = q.secretName || '';
        if (q.mergedDuplicates) row.merged_duplicates = q.mergedDuplicates;
        sheet.push(row);
    });
    return sheet;
}

/** 一行行写清楚「这题问了什么、用户选了什么」的实录，字母与上面选项表一致。 */
function buildAnswerSummary(pending) {
    const out = [];
    const merged = (pending.questions || []).reduce((n, q) => n + (q.mergedDuplicates || 0), 0);
    out.push('【问卷结果】' + (pending.title || ''));
    if (merged) out.push('（已自动合并 ' + merged + ' 个重复选项，字母以本结果为准）');
    (pending.questions || []).forEach((q, qi) => {
        const a = pending.answers[q.id] || emptyAnswer();
        out.push('');
        out.push('题' + (qi + 1) + '（' + (q.type === 'text' ? '文本'
            : (q.type === 'secret' ? '密钥'
                : (q.type === 'confirm' ? '是/否' : (q.multiple ? '多选' : '单选')))) + '）' + (q.prompt || ''));
        if (q.type !== 'text' && q.type !== 'secret') {
            out.push('  选项：' + (q.choices || []).map((c, i) => letterFor(i) + '.' + c.label).join('  '));
        }
        out.push('  用户：' + describeAnswer(q, a));
    });
    return out.join('\n');
}

function describeAnswer(q, a) {
    if (!a || a.skipped) return '跳过（未作答）';
    // 密钥题：绝不回显内容
    if (q.type === 'secret') {
        const name = q.secretName ? ('「' + q.secretName + '」') : '（未指定密钥名）';
        return (a.text ? '已填写' : '未填写') + name + '——内容不显示，也不会发给 AI';
    }
    if (q.type === 'text') return a.text ? ('「' + a.text + '」') : '（空）';
    const parts = [];
    const pick = (value) => {
        const idx = choiceIndexOf(q, value);
        return idx >= 0 ? (letterFor(idx) + '（' + q.choices[idx].label + '）') : String(value);
    };
    if (q.type === 'confirm') {
        // confirm 的选项就是 是/否，value 分别对应 'true' / 'false'
        if (a.selected[0]) parts.push(pick(a.selected[0]));
        else if (!a.otherSelected) parts.push('未选');
    } else {
        (a.selected || []).forEach((v) => { if (v !== OTHER_VALUE) parts.push(pick(v)); });
    }
    if (a.otherSelected) {
        const idx = choiceIndexOf(q, OTHER_VALUE);
        const tag = idx >= 0 ? (letterFor(idx) + '（' + OTHER_LABEL + '）') : OTHER_LABEL;
        parts.push(tag + (a.otherText ? '，用户补充：「' + a.otherText + '」' : '（未填写补充说明）'));
    }
    return parts.length ? parts.join('、') : '未选';
}

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
}

function letterFor(i) {
    return String.fromCharCode(65 + i);
}

// 包一层：无论从哪个分支 return（纯文本题会提前返回），
// 画完都要按当前可见高度重新给卡片定量。
function paintPage() {
    paintPageInner();
    fitAskCardToViewport();
}

function paintPageInner() {
    const pending = OFAI.pendingAsk;
    const card = currentCard();
    if (!pending || !card) return;
    const questions = pending.questions || [];
    const total = questions.length || 1;
    const prevIndex = pending.index || 0;
    const index = Math.min(Math.max(pending.index || 0, 0), total - 1);
    pending.index = index;
    const q = questions[index];
    const a = ensureAnswer(pending, q);

    const pageLabel = card.querySelector('.ofai-ask-page-label');
    const posText = (index + 1) + ' / ' + total;
    if (pageLabel) pageLabel.textContent = posText;
    const barPage = card.querySelector('.ofai-ask-bar-page');
    if (barPage) barPage.textContent = posText;
    // 切到新的一题时，折叠状态自动展开
    if (index !== prevIndex && askCollapsed) setAskCollapsed(false);
    const prevBtn = card.querySelector('.ofai-ask-prev');
    const nextNav = card.querySelector('.ofai-ask-next-nav');
    if (prevBtn) prevBtn.disabled = index <= 0;
    if (nextNav) nextNav.disabled = index >= total - 1;

    const primary = card.querySelector('.ofai-ask-submit');
    if (primary) {
        const last = index >= total - 1;
        primary.replaceChildren();
        primary.appendChild(document.createTextNode(last ? '提交' : '下一题'));
        const enter = el('span', 'ofai-ask-enter', '');
        enter.innerHTML = iconSvg('corner-down-left', 12);
        primary.appendChild(enter);
    }

    const page = card.querySelector('.ofai-ask-page');
    if (!page) return;
    page.replaceChildren();

    const prompt = el('div', 'ofai-ask-prompt', q.prompt || q.id || '问题');
    page.appendChild(prompt);

    if (q.type === 'text') {
        const ta = el('textarea', 'ofai-ask-input');
        ta.rows = 4;
        ta.value = a.text || '';
        ta.placeholder = '输入回答…';
        ta.addEventListener('input', () => {
            a.skipped = false;
            a.text = ta.value;
        });
        page.appendChild(ta);
        return;
    }

    // 密钥题：遮住输入，并明确告诉用户"内容不会发给 AI"。
    // 值在这里由用户亲自填，提交时由插件就地写进酒馆密钥库（见 writePendingSecrets）。
    if (q.type === 'secret') {
        const hint = el('div', 'ofai-ask-secret-hint', q.secretName
            ? ('将写入密钥名「' + q.secretName + '」。密钥值不会发送给 AI。')
            : '未指定密钥名称，此项不会保存。');
        page.appendChild(hint);
        const inp = el('input', 'ofai-ask-input ofai-ask-secret-input');
        inp.type = 'password';
        inp.autocomplete = 'off';
        inp.spellcheck = false;
        inp.placeholder = '在此粘贴密钥（不会回传给 AI）';
        inp.value = a.text || '';
        inp.addEventListener('input', () => {
            a.skipped = false;
            a.text = inp.value;
        });
        page.appendChild(inp);
        return;
    }

    const list = el('div', 'ofai-ask-choices' + (q.multiple ? ' ofai-ask-choices-multi' : ' ofai-ask-choices-single'));
    q.choices.forEach((choice, i) => {
        const block = el('div', 'ofai-ask-option-block');
        const row = el('button', 'ofai-ask-option');
        row.type = 'button';
        row.setAttribute('role', q.multiple ? 'checkbox' : 'radio');
        const isOther = choice.value === OTHER_VALUE;
        const selected = isOther ? !!a.otherSelected : a.selected.indexOf(choice.value) >= 0;
        if (selected) row.classList.add('selected');
        row.setAttribute('aria-checked', selected ? 'true' : 'false');

        row.appendChild(el('span', 'ofai-ask-letter', letterFor(i)));
        row.appendChild(el('span', 'ofai-ask-option-text', choice.label));
        row.appendChild(el('span', q.multiple ? 'ofai-ask-box' : 'ofai-ask-dot'));
        row.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            syncCurrentInputs();
            toggleChoice(q, choice);
            paintPage();
            const ans = OFAI.pendingAsk ? ensureAnswer(OFAI.pendingAsk, q) : null;
            if (choice.value === OTHER_VALUE && ans && ans.otherSelected) {
                const input = currentCard()?.querySelector('.ofai-ask-other-input');
                if (input) input.focus();
            } else {
                try { currentCard()?.focus({ preventScroll: true }); } catch { /* ignore */ }
            }
        });
        block.appendChild(row);

        if (isOther) {
            const wrap = el('div', 'ofai-ask-other-wrap');
            if (a.otherSelected) wrap.classList.add('open');
            const input = el('input', 'ofai-ask-other-input ofai-ask-input');
            input.type = 'text';
            input.placeholder = '请输入…';
            input.value = a.otherText || '';
            input.addEventListener('input', () => {
                a.skipped = false;
                a.otherSelected = true;
                a.otherText = input.value;
            });
            input.addEventListener('click', (e) => e.stopPropagation());
            wrap.appendChild(input);
            block.appendChild(wrap);
        }
        list.appendChild(block);
    });
    page.appendChild(list);
}

function buildAskCard(host, pending) {
    const card = el('div', 'ofai-ask-card');
    card.tabIndex = -1;
    card.addEventListener('pointerdown', (e) => e.stopPropagation());
    card.addEventListener('click', (e) => e.stopPropagation());

    const head = el('div', 'ofai-ask-head');
    head.appendChild(el('div', 'ofai-ask-title', pending.title || '问题'));

    const nav = el('div', 'ofai-ask-nav');
    const prev = el('button', 'ofai-ask-prev', '‹');
    prev.type = 'button';
    prev.title = '上一题';
    prev.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        goPage(-1);
    });
    const pageLabel = el('span', 'ofai-ask-page-label', '1 / 1');
    const nextNav = el('button', 'ofai-ask-next-nav', '›');
    nextNav.type = 'button';
    nextNav.title = '下一题';
    nextNav.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        goPage(1);
    });
    const collapseBtn = el('button', 'ofai-ask-collapse', '−');
    collapseBtn.type = 'button';
    collapseBtn.title = '收起或展开问卷';
    collapseBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        setAskCollapsed(!askCollapsed);
    });
    nav.appendChild(prev);
    nav.appendChild(pageLabel);
    nav.appendChild(nextNav);
    nav.appendChild(collapseBtn);
    head.appendChild(nav);
    card.appendChild(head);

    // 折叠后显示的常驻细栏：点它整条都能展开
    const bar = el('div', 'ofai-ask-bar');
    const barChevron = el('span', 'ofai-ask-bar-chevron', '');
    barChevron.innerHTML = iconSvg('chevron-right', 12);
    const barLabel = el('span', 'ofai-ask-bar-label', pending.title || '问题');
    const barPage = el('span', 'ofai-ask-bar-page', '');
    bar.appendChild(barChevron);
    bar.appendChild(barLabel);
    bar.appendChild(barPage);
    bar.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        setAskCollapsed(false);
    });
    card.appendChild(bar);

    // 可滚动正文区：长问卷不会再把卡片撑高
    const bodyWrap = el('div', 'ofai-ask-body');
    bodyWrap.appendChild(el('div', 'ofai-ask-page'));
    card.appendChild(bodyWrap);

    const foot = el('div', 'ofai-ask-foot');
    const skip = el('button', 'ofai-ask-skip', '跳过');
    skip.type = 'button';
    skip.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        skipCurrent();
    });
    const primary = el('button', 'ofai-ask-submit');
    primary.type = 'button';
    primary.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        goNextOrSubmit();
    });
    foot.appendChild(skip);
    foot.appendChild(primary);
    card.appendChild(foot);

    host.replaceChildren(card);
    // 问卷打开/关闭都会改变侧栏的钉法（打开时侧栏不再随键盘缩短），先同步一次
    try { syncMobileViewport(); } catch { /* 非手机端不用管 */ }
    paintPage();
    fitAskCardToViewport(card);
    // 刚插进 DOM 时侧栏可能还没排好版（刚打开、正在滑动），这里先量到的"可用高度"会偏小，
    // 卡片就被永久压小。补两次重算：下一帧 + 稍晚一点，布局稳定后再定一次。
    scheduleAskViewportChange();
    setTimeout(() => { try { fitAskCardToViewport(card); } catch { /* 已经关掉了 */ } }, 180);
    // 手机端：点进"其他"输入框会弹键盘，那一刻必须重新定量并把框滚进可见区。
    // 同时给卡片挂「正在输入」状态：这时问题条不能再钉住顶部，否则键盘一弹，
    // 正文区只剩问题本身，选项和输入框全被挤到看不见的地方。
    const syncTyping = () => {
        const act = (typeof document !== 'undefined') ? document.activeElement : null;
        const typing = !!(act && card.contains(act) && isAskField(act));
        card.classList.toggle('ofai-ask-typing', typing);
    };
    card.addEventListener('focusin', () => { syncTyping(); scheduleAskViewportChange(); });
    card.addEventListener('focusout', () => {
        setTimeout(() => { syncTyping(); scheduleAskViewportChange(); }, 0);
    });
    try { card.focus({ preventScroll: true }); } catch { /* ignore */ }
}

/**
 * 问卷结束（答完 / 取消 / 被新问卷替换 / 界面打不开）时，把底部状态从「等待问卷…」改回去。
 * 之前三个结束路径都没有复位状态，所以答完问卷后底部会一直留着黄色的「等待问卷…」；
 * 而生成那边是在**异常分支**里设的这句话，正常继续的路径不会覆盖它。
 */
export function clearAskStatus() {
    // 问卷属于当前可见那一轮：恢复的是它的“生成中”，不是把后台轮的状态写成前台生成。
    if (setVisibleRunStatus('生成中…', '#4CAF50', 'processing', false)) return;
    if (!OFAI.isGenerating) setStatus('就绪', '#999');
}

export function cancelPendingAsk(reason) {
    const pending = OFAI.pendingAsk;
    if (!pending) return;
    OFAI.pendingAsk = null;
    unbindAskKeys();
    renderAskHost();
    clearAskStatus();
    pending.finish({ cancelled: true, error: reason || '用户取消了问卷' });
}

export function renderAskHost() {
    const host = ensureAskHost();
    if (!host) return;
    const pending = OFAI.pendingAsk;
    if (!pending) {
        unbindAskKeys();
        unbindAskViewport();
        host.classList.remove('ofai-ask-open');
        host.style.display = 'none';
        host.replaceChildren();
        delete host.dataset.askId;
        return;
    }
    host.classList.add('ofai-ask-open');
    host.style.display = 'block';
    bindAskViewport();
    if (host.dataset.askId === pending.id && host.querySelector(':scope > .ofai-ask-card')) {
        bindAskKeys();
        fitAskCardToViewport();
        return;
    }
    host.dataset.askId = pending.id;
    buildAskCard(host, pending);
    bindAskKeys();
}

/**
 * 把问卷里的密钥题就地写进酒馆密钥库。
 * 必须在构造 answers / summary **之前**调用，并且写完立刻把值从内存里抹掉 ——
 * 这样值只存在过一瞬间，且从未进入任何回传给模型的结构。
 * 返回的只有「名字 + 成功/失败」，没有值。
 */
async function writePendingSecrets(pending) {
    const out = [];
    for (const q of pending.questions || []) {
        if (q.type !== 'secret') continue;
        const a = pending.answers[q.id] || emptyAnswer();
        const value = String(a.text == null ? '' : a.text);
        a.text = '';   // 先消费掉，任何后续路径都不会再看到它
        if (!q.secretName) {
            out.push({ name: '', ok: false, error: '未指定密钥名称，已跳过此题' });
            continue;
        }
        if (!value) {
            out.push({ name: q.secretName, ok: false, error: '用户没有填写' });
            continue;
        }
        try {
            const { writeSecret } = await import('../src/secrets.js');
            await writeSecret(q.secretName, value);
            out.push({ name: q.secretName, ok: true });
        } catch (e) {
            out.push({ name: q.secretName, ok: false, error: e.message || String(e) });
        }
    }
    return out;
}

async function submitAsk() {
    const pending = OFAI.pendingAsk;
    if (!pending) return;
    syncCurrentInputs();
    // 先写密钥（值在这里被消费掉），再构造答案
    let secrets = [];
    try {
        secrets = await writePendingSecrets(pending);
    } catch (e) {
        secrets = [{ ok: false, error: e.message || String(e) }];
    }
    const answers = collectAnswers(pending);
    const sheet = buildAnswerSheet(pending);
    const summary = buildAnswerSummary(pending);
    // 令牌带 TTL / 上限，登记逻辑统一在 state.js（addConfirmToken）
    addConfirmToken(pending.id, { askId: pending.id });
    OFAI.pendingAsk = null;
    unbindAskKeys();
    renderAskHost();
    clearAskStatus();
    pending.finish({ cancelled: false, answers, sheet, summary, secrets, confirm_token: pending.id });
}

export function requestUserAnswers({ title, questions }) {
    const list = Array.isArray(questions) ? questions : [];
    if (!list.length) {
        return Promise.resolve({ cancelled: true, error: '问卷没有问题' });
    }
    if (OFAI.pendingAsk) {
        cancelPendingAsk('被新的问卷替换');
    }
    return new Promise((resolve) => {
        const normalized = list.map(normalizeQuestion);
        askCollapsed = false;
        const answers = {};
        normalized.forEach((q) => { answers[q.id] = emptyAnswer(); });
        OFAI.pendingAsk = {
            id: 'ask_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
            title: title || '问题',
            questions: normalized,
            answers,
            index: 0,
            finish: resolve,
        };
        Promise.resolve(ensureSidebarOpen()).then(() => {
            try {
                renderAskHost();
                setVisibleRunStatus('等待填写问卷…', '#ffeb3b', 'await-user');
                const host = ensureAskHost();
                if (!host || !host.querySelector('.ofai-ask-card')) {
                    throw new Error('侧栏问卷容器不可用');
                }
            } catch (e) {
                const pending = OFAI.pendingAsk;
                OFAI.pendingAsk = null;
                unbindAskKeys();
                try { renderAskHost(); } catch { /* ignore */ }
                clearAskStatus();
                if (pending) pending.finish({ cancelled: true, error: '问卷无法显示，已跳过本次问卷' });
            }
        });
    });
}
