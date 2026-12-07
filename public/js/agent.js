// Agent panels: each launches one organization's agent and follows its output.
(() => {
  async function api(url, body) {
    const res = await fetch(url, body === undefined
      ? {}
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Request failed (' + res.status + ')');
    return data;
  }

  function element(tag, props) {
    return Object.assign(document.createElement(tag), props);
  }

  // Build a panel inside root. Returns a function that stops following (the run itself continues).
  function mount(root, org, { watch = false } = {}) {
    const task = element('textarea', { rows: 3, placeholder: "What should this organization's agent do?" });
    task.setAttribute('aria-label', 'Task');
    const runButton = element('button', { type: 'button', className: 'btn btn-primary', textContent: 'Launch Agent' });
    const stopButton = element('button', { type: 'button', className: 'btn btn-danger', textContent: 'Stop', disabled: true });
    const history = element('select', {});
    history.setAttribute('aria-label', 'Previous runs');
    const status = element('span', { className: 'text-muted' });
    status.setAttribute('role', 'status');
    const terminal = element('pre', { className: 'terminal', tabIndex: 0 });
    terminal.setAttribute('aria-label', 'Agent output');
    const group = element('div', { className: 'form-group' });
    group.append(task);
    root.append(group, runButton, ' ', stopButton, ' ', history, ' ', status, terminal);

    let current = null; // { id, offset }
    let timer = null;
    let closed = false;

    async function poll(run) {
      try {
        const data = await api('/agent/runs/' + run.id + '?offset=' + run.offset);
        if (closed || run !== current) return; // closed, or another run was selected meanwhile
        const atBottom = terminal.scrollHeight - terminal.scrollTop - terminal.clientHeight < 20;
        // Strip ANSI colour codes; textContent keeps agent output inert.
        terminal.textContent += data.output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
        if (atBottom) terminal.scrollTop = terminal.scrollHeight;
        run.offset = data.offset;
        status.textContent = data.status.replace('_', ' ');
        stopButton.disabled = data.status !== 'running';
        if (data.status === 'running') timer = setTimeout(() => poll(run), 1000);
      } catch (error) {
        status.textContent = error.message;
      }
    }

    function follow(id, taskText) {
      clearTimeout(timer);
      current = { id, offset: 0 };
      terminal.textContent = '> ' + taskText + '\n\n';
      poll(current);
    }

    async function loadHistory() {
      const { runs } = await api('/organizations/' + org + '/agent/runs');
      history.replaceChildren(...runs.map((r) => {
        const option = new Option(new Date(r.startedAt).toLocaleString() + ' · ' + r.task.slice(0, 40), r.id);
        option.dataset.task = r.task;
        return option;
      }));
      history.hidden = runs.length === 0;
      return runs;
    }

    runButton.addEventListener('click', async () => {
      runButton.disabled = true;
      try {
        const { id } = await api('/organizations/' + org + '/agent/runs', { task: task.value });
        follow(id, task.value.trim());
        await loadHistory();
      } catch (error) {
        status.textContent = error.message;
      } finally {
        runButton.disabled = false;
      }
    });

    stopButton.addEventListener('click', () => {
      if (current) api('/agent/runs/' + current.id + '/stop', {}).catch((e) => { status.textContent = e.message; });
    });

    history.addEventListener('change', () => follow(history.value, history.selectedOptions[0].dataset.task));

    // With watch, runs started elsewhere (topics) appear in the terminal as they begin.
    let newest = null;
    let watcher = null;
    async function refresh() {
      try {
        const runs = await loadHistory();
        if (runs.length && runs[0].id !== newest) {
          newest = runs[0].id;
          follow(runs[0].id, runs[0].task);
        } else if (current) {
          history.value = current.id;
        }
      } catch (error) {
        status.textContent = error.message;
      }
      if (watch && !closed) watcher = setTimeout(refresh, 2000);
    }
    refresh();

    return () => { closed = true; clearTimeout(timer); clearTimeout(watcher); };
  }

  window.waypointAgent = { mount, api };

  // Organization page: a single fixed panel.
  const single = document.getElementById('agent');
  if (single) mount(single, single.dataset.org);

  // Agents workspace: open any number of AI organizations side by side.
  const picker = document.getElementById('agent-picker');
  if (!picker) return;
  const panels = document.getElementById('agent-panels');
  const open = new Map(); // org id -> { card, close }
  const STORAGE_KEY = 'waypoint.openAgents';

  function remember() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify([...open.keys()])); } catch { /* optional */ }
  }

  function openPanel(org) {
    const option = [...picker.options].find((o) => o.value === org);
    if (!option || !org || open.has(org)) return;
    const card = element('div', { className: 'card' });
    const header = element('div', { className: 'card-header' });
    const close = element('button', { type: 'button', className: 'btn btn-sm btn-secondary', textContent: 'Close' });
    header.append(element('h2', { textContent: option.textContent }), close);
    const body = element('div', { className: 'card-body' });
    card.append(header, body);
    panels.append(card);
    const stopFollowing = mount(body, org);
    open.set(org, { card });
    close.addEventListener('click', () => {
      stopFollowing();
      card.remove();
      open.delete(org);
      remember();
    });
    remember();
  }

  let saved = [];
  try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]'); } catch { /* optional */ }
  saved.forEach(openPanel);

  document.getElementById('agent-open').addEventListener('click', () => openPanel(picker.value));
  document.getElementById('agent-open-all').addEventListener('click', () => {
    [...picker.options].forEach((o) => openPanel(o.value));
  });
})();
