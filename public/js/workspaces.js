// Workspace overview actions: pause, resume, close, reopen.
(() => {
  const msg = document.getElementById('workspaces-msg');
  const templateSelect = document.getElementById('ws-template');
  const nameInput = document.getElementById('ws-name');
  if (templateSelect && nameInput) {
    const syncRequired = () => { nameInput.required = !templateSelect.value; };
    templateSelect.addEventListener('change', syncRequired);
    syncRequired();
  }

  document.addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-ws-action]');
    if (!button) return;

    const id = button.dataset.wsId;
    const status = button.dataset.wsAction;
    const running = Number(button.dataset.wsRunning || '0');
    const openTopics = Number(button.dataset.wsOpen || '0');

    if (status === 'paused' && running > 0) {
      if (!confirm(`Pause this workspace? ${running} running agent(s) will be stopped and returned to the queue.`)) return;
    } else if (status === 'closed') {
      const detail = running > 0
        ? `${running} running agent(s) will be stopped and this workspace will become read-only.`
        : openTopics > 0
          ? `It still has ${openTopics} open topic(s). Closing makes it read-only until reopened.`
          : 'Closing removes this workspace from the active switcher until reopened.';
      if (!confirm(`Close this workspace? ${detail}`)) return;
    }

    button.disabled = true;
    try {
      const res = await fetch(`/workspaces/${encodeURIComponent(id)}/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      window.location.reload();
    } catch (error) {
      if (msg) msg.textContent = error.message;
      button.disabled = false;
    }
  });
})();
