/**
 * AI 对话流原有 .ofai-code 代码块的右上角复制按钮。
 * 只加一枚小图标按钮：不改语言条、pre/code 的任何旧样式，不包 Markdown 原生 pre，不改正文。
 */
import { iconSvg } from './icons.js';

const COPY_DONE_MS = 1600;
const COPY_FAIL_MS = 2600;

/** 实际复制全文：优先用户手势里的 execCommand（http 酒馆也可用），失败才降级到异步 clipboard。 */
export async function copyCodeText(text) {
    const value = String(text == null ? '' : text);
    if (!value) return false;
    let ok = false;
    let ta = null;
    try {
        ta = document.createElement('textarea');
        ta.value = value;
        ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;pointer-events:none;';
        document.body.appendChild(ta);
        ta.select();
        ta.setSelectionRange(0, value.length);
        ok = !!document.execCommand('copy');
    } catch { ok = false; }
    try { if (ta) ta.remove(); } catch { /* 已移除 */ }
    if (!ok && globalThis.navigator && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        try { await navigator.clipboard.writeText(value); ok = true; } catch { ok = false; }
    }
    return ok;
}

function readCodeText(wrap) {
    const pre = wrap && wrap.querySelector(':scope > pre');
    if (!pre) return '';
    const code = pre.querySelector(':scope > code');
    return String((code || pre).textContent || '');
}

function paintCopyButton(wrap, state) {
    const btn = wrap && wrap.querySelector(':scope > .ofai-code-copy');
    if (!btn) return;
    const ico = btn.querySelector('.ofai-code-copy-ico');
    const failed = state === 'failed';
    const done = state === 'done';
    if (ico) ico.innerHTML = iconSvg(failed ? 'x' : done ? 'check' : 'copy', 14);
    btn.classList.toggle('is-done', done);
    btn.classList.toggle('is-failed', failed);
    btn.dataset.copyState = state;
    const aria = failed ? '复制失败' : done ? '已复制' : '复制代码';
    btn.setAttribute('aria-label', aria);
    btn.title = btn.disabled ? '代码生成完成后可复制' : failed ? '复制失败，点击重试' : done ? '已复制' : '复制代码';
}

/** 创建/更新按钮；流式期间复用同一节点，内容变化只重置反馈，不重建 DOM。 */
export function syncCodeCopyState(wrap, opts = {}) {
    if (!wrap) return null;
    let btn = wrap.querySelector(':scope > .ofai-code-copy');
    if (!btn) {
        btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ofai-code-copy';
        btn.dataset.copyState = 'idle';
        const ico = document.createElement('span');
        ico.className = 'ofai-code-copy-ico';
        ico.innerHTML = iconSvg('copy', 14);
        btn.appendChild(ico);
        btn.addEventListener('click', async (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            if (btn.disabled) return;
            const seq = (wrap._ofaiCodeCopySeq || 0) + 1;
            wrap._ofaiCodeCopySeq = seq;
            if (wrap._ofaiCodeCopyTimer) { clearTimeout(wrap._ofaiCodeCopyTimer); wrap._ofaiCodeCopyTimer = 0; }
            const text = readCodeText(wrap);
            const ok = text ? await copyCodeText(text) : false;
            if (seq !== wrap._ofaiCodeCopySeq || !btn.isConnected) return;
            paintCopyButton(wrap, ok ? 'done' : 'failed');
            wrap._ofaiCodeCopyTimer = setTimeout(() => {
                wrap._ofaiCodeCopyTimer = 0;
                if (btn.isConnected && !btn.disabled) paintCopyButton(wrap, 'idle');
            }, ok ? COPY_DONE_MS : COPY_FAIL_MS);
        });
        wrap.appendChild(btn);
    }
    const text = opts.text != null ? String(opts.text) : readCodeText(wrap);
    if (wrap._ofaiCodeCopySrc !== text) {
        wrap._ofaiCodeCopySrc = text;
        wrap._ofaiCodeCopySeq = (wrap._ofaiCodeCopySeq || 0) + 1;
        if (wrap._ofaiCodeCopyTimer) { clearTimeout(wrap._ofaiCodeCopyTimer); wrap._ofaiCodeCopyTimer = 0; }
        paintCopyButton(wrap, 'idle');
    }
    btn.disabled = opts.closed === false;
    paintCopyButton(wrap, btn.dataset.copyState || 'idle');
    return btn;
}
