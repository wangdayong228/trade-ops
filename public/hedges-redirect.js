(() => {
  'use strict';
  const id = new URLSearchParams(window.location.search).get('id');
  window.location.replace(id ? `/?id=${encodeURIComponent(id)}#task-detail` : '/');
})();
