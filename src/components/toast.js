let toastTimer = null;

export function showToast(message, isError = false) {
  let el = document.getElementById('global-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'global-toast';
    document.body.appendChild(el);
  }
  el.className = `toast${isError ? ' error' : ''}`;
  el.textContent = message;
  el.style.display = 'block';

  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    if (el) el.style.display = 'none';
  }, 3200);
}
