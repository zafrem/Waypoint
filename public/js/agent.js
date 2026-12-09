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

  // Terminal rendering: lines are styled by their Claude Code style prefix, ANSI colours become spans.
  // Everything goes through textContent, so agent output stays inert.
  const ANSI = /\x1b\[([0-9;?]*)([A-Za-z])/g;
  const COLOURS = { 30: 'k', 31: 'r', 32: 'g', 33: 'y', 34: 'b', 35: 'm', 36: 'c', 37: 'w', 90: 'dim' };

  function styleLine(line, text) {
    if (/^● \w[\w.:-]*\(/.test(text)) line.classList.add('term-tool');
    else if (text.startsWith('● ')) line.classList.add('term-msg');
    else if (/^\s+⎿/.test(text)) line.classList.add('term-result');
    else if (/^\s+… \+\d+ lines/.test(text)) line.classList.add('term-result');
    else if (/^error:/i.test(text)) line.classList.add('term-error');
    else if (text.startsWith('> ')) line.classList.add('term-prompt');
  }

  function appendAnsi(line, text) {
    let classes = [];
    let last = 0;
    const put = (chunk) => {
      if (!chunk) return;
      if (!classes.length) return line.append(chunk);
      line.append(element('span', { className: classes.join(' '), textContent: chunk }));
    };
    for (const match of text.matchAll(ANSI)) {
      put(text.slice(last, match.index));
      last = match.index + match[0].length;
      if (match[2] !== 'm') continue; // only colours; cursor movement is ignored
      for (const code of (match[1] || '0').split(';').map(Number)) {
        if (code === 0) classes = [];
        else if (code === 1) classes.push('term-bold');
        else if (code === 2) classes.push('term-dim');
        else if (code === 39) classes = classes.filter((c) => !c.startsWith('term-fg-'));
        else if (COLOURS[code]) classes.push('term-fg-' + COLOURS[code]);
      }
    }
    put(text.slice(last));
  }

  // Appends text to the terminal element, continuing an unfinished last line.
  function write(terminal, text) {
    const parts = text.split('\n');
    parts.forEach((part, index) => {
      let line = terminal.lastElementChild;
      if (!line || line.dataset.done) {
        line = element('div', { className: 'term-line' });
        terminal.append(line);
      }
      if (part) {
        line.raw = (line.raw || '') + part.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
        appendAnsi(line, part);
        styleLine(line, line.raw);
      }
      if (index < parts.length - 1) line.dataset.done = '1';
    });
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
    const terminal = element('div', { className: 'terminal', tabIndex: 0 });
    terminal.setAttribute('role', 'log');
    terminal.setAttribute('aria-label', 'Agent output');
    const working = element('div', { className: 'term-working', hidden: true });
    const frame = element('div', { className: 'term-window' });
    const bar = element('div', { className: 'term-bar' });
    bar.append(element('span', { className: 'term-dots' }), element('span', { className: 'term-title', textContent: 'agent' }));
    frame.append(bar, terminal, working);
    const group = element('div', { className: 'form-group' });
    group.append(task);
    root.append(group, runButton, ' ', stopButton, ' ', history, ' ', status, frame);

    let current = null; // { id, offset }
    let timer = null;
    let closed = false;

    async function poll(run) {
      try {
        const data = await api('/agent/runs/' + run.id + '?offset=' + run.offset);
        if (closed || run !== current) return; // closed, or another run was selected meanwhile
        const atBottom = terminal.scrollHeight - terminal.scrollTop - terminal.clientHeight < 20;
        // Strip ANSI colour codes; textContent keeps agent output inert.
        write(terminal, data.output);
        if (atBottom) terminal.scrollTop = terminal.scrollHeight;
        run.offset = data.offset;
        status.textContent = data.status.replace('_', ' ');
        stopButton.disabled = data.status !== 'running';
        showWorking(data.status === 'running');
        if (data.status === 'running') timer = setTimeout(() => poll(run), 1000);
      } catch (error) {
        status.textContent = error.message;
      }
    }

    let ticker = null;
    function showWorking(on) {
      clearInterval(ticker);
      working.hidden = !on;
      if (!on) return;
      const frames = ['✻', '✽', '✶', '✳', '✢'];
      const began = Date.now();
      let n = 0;
      const draw = () => {
        working.textContent = frames[n++ % frames.length] + ' Working… (' + Math.floor((Date.now() - began) / 1000) + 's · esc to interrupt)';
      };
      draw();
      ticker = setInterval(draw, 400);
    }

    function follow(id, taskText) {
      clearTimeout(timer);
      current = { id, offset: 0 };
      terminal.replaceChildren();
      write(terminal, '> ' + taskText + '\n\n');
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

    return () => { closed = true; clearTimeout(timer); clearInterval(ticker); clearTimeout(watcher); };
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
