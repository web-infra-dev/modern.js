export function showStartupStatus(text: string) {
  const status = document.createElement('aside');
  status.setAttribute('aria-label', 'Application startup');
  status.textContent = text;
  document.body.prepend(status);
}
