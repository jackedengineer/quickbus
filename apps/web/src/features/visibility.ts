/** Skips the refresh while this tab is in the background. */
export const whenVisible = (refresh: () => void) => () => {
  if (document.visibilityState === 'visible') refresh();
};
/** Refreshes whenever the customer returns to this tab, until stopped. */
export function refreshOnReturn(refresh: () => void) {
  const returned = whenVisible(refresh);
  window.addEventListener('focus', returned);
  document.addEventListener('visibilitychange', returned);
  return () => {
    window.removeEventListener('focus', returned);
    document.removeEventListener('visibilitychange', returned);
  };
}
