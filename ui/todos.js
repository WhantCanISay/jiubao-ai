import { OFAI, setSessionUiSync } from '../src/state.js';
import { $, fitSidebarToViewport } from './dom.js';
import { iconEl, iconSvg } from './icons.js';

setSessionUiSync(() => { renderTodoBar(); });

function createTodoBarEl() {
    const bar = document.createElement('div');
    bar.className = 'ofai-todo-bar';
    bar.id = 'ofai-todo-bar';
    bar.dataset.open = '1';
    return bar;
}

function placeTodoBar(parent, bar) {
    if (!parent || !bar) return;
    const conv = parent.querySelector(':scope > #ofai-conv-host')
        || parent.querySelector(':scope > .ofai-conv-host');
    const files = parent.querySelector(':scope > #ofai-file-panel');
    if (bar.parentNode !== parent) {
        if (conv && conv.parentNode === parent) parent.insertBefore(bar, conv);
        else if (files && files.parentNode === parent) parent.insertBefore(bar, files.nextSibling);
        else parent.appendChild(bar);
        return;
    }
    if (conv && conv.parentNode === parent && bar.nextElementSibling !== conv) {
        parent.insertBefore(bar, conv);
    }
}

function hideBar(bar) {
    bar.classList.remove('is-visible');
    bar.classList.add('is-empty');
    bar.hidden = true;
    bar.style.display = 'none';
    bar.innerHTML = '';
}

function showBar(bar) {
    bar.classList.add('is-visible');
    bar.classList.remove('is-empty');
    bar.hidden = false;
    bar.removeAttribute('hidden');
    bar.style.removeProperty('display');
    bar.style.display = 'block';
}

export function renderTodoBar() {
    // 待办栏有内容/没内容、几行，都会改变侧栏占用的高度；渲染完重新看一次够不够高。
    try {
        return renderTodoBarInner();
    } finally {
        fitSidebarToViewport(true);
    }
}

function renderTodoBarInner() {
    const sidebar = $('ofai-sidebar');
    let bar = $('ofai-todo-bar');
    const todos = Array.isArray(OFAI.todos) ? OFAI.todos : [];
    if (!bar && sidebar && todos.length) {
        bar = createTodoBarEl();
        placeTodoBar(sidebar, bar);
    }
    if (!bar) return;
    if (sidebar) placeTodoBar(sidebar, bar);
    if (!todos.length) {
        hideBar(bar);
        return;
    }
    showBar(bar);
    const open = bar.dataset.open !== '0';
    const done = todos.filter((t) => t.status === 'completed').length;
    bar.innerHTML = '';
    const hdr = document.createElement('div');
    hdr.className = 'ofai-todo-hdr';
    hdr.replaceChildren(iconEl(open ? 'chevron-down' : 'chevron-right', 12),
        document.createTextNode(' 待办 ' + done + '/' + todos.length));
    hdr.onclick = () => {
        bar.dataset.open = open ? '0' : '1';
        renderTodoBar();
    };
    bar.appendChild(hdr);
    if (!open) return;
    todos.forEach((t) => {
        const row = document.createElement('div');
        row.className = 'ofai-todo-row ofai-todo-' + t.status;
        row.replaceChildren(iconEl(mark(t.status), 12), document.createTextNode(' ' + t.content));
        bar.appendChild(row);
    });
}

// 待办状态 → 图标名（completed 对勾、cancelled 方块、其余空心圈）
function mark(status) {
    if (status === 'completed') return 'check';
    if (status === 'cancelled') return 'square';
    return 'circle';
}

export function mountTodoBar(parent) {
    const bar = $('ofai-todo-bar') || createTodoBarEl();
    placeTodoBar(parent, bar);
    renderTodoBar();
    return bar;
}
