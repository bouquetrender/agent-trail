(() => {
  const api = acquireVsCodeApi();
  const root = document.getElementById('changes');
  let lastHtml;
  root.addEventListener('click', event => {
    const button = event.target.closest('button[data-action]') ||
      event.target.closest('.row.file, .row.hunk')?.querySelector('button.name[data-action]');
    if (button) { api.postMessage({ action: button.dataset.action }); }
  });
  window.addEventListener('message', ({ data }) => {
    if (typeof data.html !== 'string' || lastHtml === data.html) { return; }
    const focus = document.activeElement?.dataset.action;
    const top = window.scrollY;
    root.innerHTML = data.html;
    lastHtml = data.html;
    if (focus) {
      const button = root.querySelector('button[data-action="' + CSS.escape(focus) + '"]') ||
        root.querySelector('.review button, .section button');
      button?.focus({ preventScroll: true });
    }
    window.scrollTo(0, top);
  });
  api.postMessage({ ready: true });
})();
