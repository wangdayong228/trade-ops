(() => {
  'use strict';
  const byId = id => document.getElementById(id);
  const composer = byId('composer');
  const trigger = byId('new-hedge');
  function showComposer(open = true) {
    composer.hidden = !open;
    trigger.setAttribute('aria-expanded', String(open));
  }
  trigger.addEventListener('click', () => {
    showComposer(composer.hidden);
    if (!composer.hidden) {
      composer.scrollIntoView({ block: 'start' });
      byId('task-type').focus({ preventScroll: true });
    }
  });
  byId('close-composer').addEventListener('click', () => { showComposer(false); trigger.focus(); });
  byId('resume-form').addEventListener('submit', () => showComposer());
  window.tradeOpsWorkbench = { showComposer };
})();
