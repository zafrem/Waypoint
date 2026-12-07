// Workspace board: multi-workspace switcher, pause/close lifecycle, topics on top, one live terminal per AI unit below.
(() => {
  const board = document.getElementById('board');
  if (!board) return;
  const { mount, api } = window.waypointAgent;
  const workspaceId = board.dataset.workspace;
  const base = '/workspaces/' + workspaceId;
  const message = document.getElementById('board-msg');
  const topics = document.getElementById('topics');
  const panels = document.getElementById('unit-panels');
  const auto = document.getElementById('auto');
  const toSelect = document.querySelector('#new-topic select');
  const tabsEl = document.getElementById('workspace-tabs');
  const statusBadge = document.getElementById('workspace-status-badge');
  const statusBanner = document.getElementById('workspace-status-banner');
  const newWorkCard = document.getElementById('new-work-card');
  const btnPause = document.getElementById('btn-pause');
  const btnResume = document.getElementById('btn-resume');
  const btnClose = document.getElementById('btn-close');
  const btnReopen = document.getElementById('btn-reopen');

  const mounted = new Map(); // unit id -> title element
  let units = [];
  let workspaceStatus = board.dataset.status || 'active';
  let latestTopics = [];
  let shown = '';
  let shownTabs = '';

  const el = (tag, props, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  };

  async function send(url, body) {
    try {
      await api(url, body);
      message.textContent = '';
      await refresh();
      return true;
    } catch (error) {
      message.textContent = error.message;
      return false;
    }
  }

  const unitName = (id) => units.find((u) => u.id === id)?.name ?? 'Manager';

  function updateStatusUi(status) {
    workspaceStatus = status;
    board.dataset.status = status;

    if (statusBadge) {
      statusBadge.textContent = status === 'paused' ? 'Paused' : status === 'closed' ? 'Closed' : 'Active';
      statusBadge.className = 'badge ' + (status === 'paused' ? 'badge-warning' : status === 'closed' ? '' : 'badge-success');
    }
    if (statusBanner) {
      statusBanner.hidden = status === 'active';
      statusBanner.className = 'alert alert-persistent ' + (status === 'paused' ? 'alert-warning' : status === 'closed' ? 'alert-error' : '');
      statusBanner.textContent = status === 'paused'
        ? 'This workspace is paused. Running agents were stopped and returned to the queue. Click Resume to continue running topics.'
        : status === 'closed'
          ? 'This workspace is closed (read-only archive). Click Reopen Workspace to add topics or run agents again.'
          : '';
    }
    if (btnPause) btnPause.hidden = status !== 'active';
    if (btnResume) btnResume.hidden = status !== 'paused';
    if (btnClose) btnClose.hidden = status === 'closed';
    if (btnReopen) btnReopen.hidden = status !== 'closed';
    if (newWorkCard) newWorkCard.hidden = status === 'closed';
    auto.disabled = status !== 'active';
  }

  function renderSwitcher(list) {
    if (!tabsEl || !Array.isArray(list)) return;
    const visible = list.filter((w) => w.status !== 'closed' || w.id === workspaceId);
    const snapshot = JSON.stringify(visible);
    if (snapshot === shownTabs) return;
    shownTabs = snapshot;

    tabsEl.replaceChildren(...visible.map((w) => {
      const tab = el('a', {
        href: '/workspaces/' + w.id,
        className: 'workspace-tab ' + (w.id === workspaceId ? 'active ' : '') + 'workspace-tab-' + w.status,
      }, el('span', { className: 'workspace-tab-name', textContent: w.name }));
      if (w.status === 'paused') tab.append(' ', el('span', { className: 'badge badge-warning', textContent: 'Paused' }));
      if (w.status === 'closed') tab.append(' ', el('span', { className: 'badge', textContent: 'Closed' }));
      if (w.counts.running > 0) tab.append(' ', el('span', { className: 'badge badge-info', textContent: w.counts.running + ' running' }));
      if (w.counts.waiting > 0) tab.append(' ', el('span', { className: 'badge badge-warning', textContent: w.counts.waiting + ' needs you' }));
      return tab;
    }));
  }

  function topicCard(topic) {
    const where = topic.status === 'waiting' ? 'needs you' : topic.status + ' · ' + unitName(topic.orgId);
    const log = el('ul', {}, ...topic.events.map((e) => el('li', {}, el('strong', { textContent: e.actor + ': ' }), e.note)));
    const details = el('details', { className: 'topic topic-' + topic.status, open: topic.status === 'waiting' },
      el('summary', {}, el('strong', { textContent: topic.title }), ' ', el('span', { className: 'badge', textContent: where })),
      el('p', { textContent: topic.body }), log);
    details.dataset.id = topic.id;

    if (topic.status === 'running' || workspaceStatus === 'closed') return details;
    const to = el('select', {}, ...units.map((u) => new Option(u.name, u.id)));
    to.setAttribute('aria-label', 'Send to');
    if (topic.orgId) to.value = topic.orgId;
    const note = el('input', { type: 'text', placeholder: 'Your note or decision', size: 40 });
    note.setAttribute('aria-label', 'Note');
    const button = (text, style, onclick, disabled = false) =>
      el('button', { type: 'button', className: 'btn btn-sm ' + style, textContent: text, onclick, disabled });
    const actions = el('div', { className: 'inline-form' }, note, to,
      button('Send', 'btn-secondary', () => send('/topics/' + topic.id + '/reply', { to: to.value, note: note.value })));
    if (topic.status === 'queued') {
      actions.append(button('Run now', 'btn-primary', () => send('/topics/' + topic.id + '/run', {}), workspaceStatus !== 'active'));
    }
    if (topic.status !== 'done') {
      actions.append(button('Close', 'btn-danger', () => send('/topics/' + topic.id + '/reply', { note: note.value })));
    }
    details.append(actions);
    return details;
  }

  // One terminal per unit, with its title editable in place.
  function addPanel(unit) {
    const title = el('h2', {});
    const rename = el('button', { type: 'button', className: 'btn btn-sm btn-secondary', textContent: 'Rename' });
    rename.addEventListener('click', () => {
      const current = units.find((u) => u.id === unit.id)?.name ?? unit.name;
      const name = window.prompt('New title for this unit', current);
      if (name !== null && name.trim() !== current) send(base + '/units/' + unit.id + '/rename', { name });
    });
    const edit = el('a', { href: '/organizations/' + unit.id + '/edit', className: 'btn btn-sm btn-secondary', textContent: 'Edit' });
    const body = el('div', { className: 'card-body' });
    panels.append(el('div', { className: 'card' },
      el('div', { className: 'card-header unit-header' }, title, el('span', {}, rename, ' ', edit)), body));
    mounted.set(unit.id, title);
    mount(body, unit.id, { watch: true });
  }

  function render(state) {
    units = state.units;
    latestTopics = state.topics;
    updateStatusUi(state.status || 'active');
    auto.checked = state.auto;
    renderSwitcher(state.workspaces);

    const selected = toSelect.value;
    toSelect.replaceChildren(...units.map((u) => new Option(u.name, u.id)));
    if (units.some((u) => u.id === selected)) toSelect.value = selected;

    for (const unit of units) {
      if (!mounted.has(unit.id)) addPanel(unit);
      mounted.get(unit.id).textContent = unit.name + ' · ' + unit.agent;
    }

    // Redraw only on change, and not while a note is being typed.
    const snapshot = JSON.stringify([state.status, state.topics, state.units]);
    if (snapshot === shown || topics.contains(document.activeElement) && document.activeElement.tagName !== 'SUMMARY') return;
    shown = snapshot;
    const open = new Map([...topics.children].map((d) => [d.dataset.id, d.open]));
    topics.replaceChildren(...(state.topics.length
      ? state.topics.map((t) => {
        const card = topicCard(t);
        if (open.has(t.id)) card.open = open.get(t.id) || t.status === 'waiting';
        return card;
      })
      : [el('p', { className: 'text-muted', textContent: 'No topics yet.' })]));
  }

  async function refresh() {
    if (topics.contains(document.activeElement)) document.activeElement.blur();
    render(await api(base + '/state'));
  }

  async function changeStatus(nextStatus) {
    const running = latestTopics.filter((t) => t.status === 'running').length;
    const openCount = latestTopics.filter((t) => t.status !== 'done').length;
    if (nextStatus === 'paused' && running > 0) {
      if (!confirm(`Pause this workspace? ${running} running agent(s) will be stopped and returned to the queue.`)) return;
    } else if (nextStatus === 'closed') {
      const detail = running > 0
        ? `${running} running agent(s) will be stopped and this workspace will become read-only.`
        : openCount > 0
          ? `It still has ${openCount} open topic(s). Closing makes it read-only until reopened.`
          : 'Closing removes this workspace from the active switcher until reopened.';
      if (!confirm(`Close this workspace? ${detail}`)) return;
    }
    await send(base + '/status', { status: nextStatus });
  }

  btnPause?.addEventListener('click', () => changeStatus('paused'));
  btnResume?.addEventListener('click', () => changeStatus('active'));
  btnClose?.addEventListener('click', () => changeStatus('closed'));
  btnReopen?.addEventListener('click', () => changeStatus('active'));

  function bind(id, path) {
    const form = document.getElementById(id);
    if (!form) return;
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (await send(base + path, Object.fromEntries(new FormData(form)))) form.reset();
    });
  }
  bind('new-topic', '/topics');
  bind('new-unit', '/units');
  auto.addEventListener('change', () => send(base + '/auto', { enabled: auto.checked }));

  (async function loop() {
    try { render(await api(base + '/state')); } catch (error) { message.textContent = error.message; }
    setTimeout(loop, 2000);
  })();
})();
