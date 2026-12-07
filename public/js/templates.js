// Load a template file and confirm destructive template actions.
(() => {
  const message = document.getElementById('template-msg');

  document.getElementById('template-upload').addEventListener('click', async () => {
    const file = document.getElementById('template-file').files[0];
    if (!file) { message.textContent = 'Choose a file first.'; return; }
    try {
      const res = await fetch('/templates/upload', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: await file.text() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { message.textContent = data.error || 'Could not load the file.'; return; }
      window.location.href = '/templates?success=' + encodeURIComponent('Loaded template "' + data.name + '".');
    } catch (error) {
      message.textContent = error.message;
    }
  });

  document.querySelectorAll('form[data-confirm]').forEach((form) => {
    form.addEventListener('submit', (event) => {
      if (!window.confirm(form.dataset.confirm)) event.preventDefault();
    });
  });
})();
