const REDEEM_URL = 'https://companions.vaulthunters.gg/redeem';

export async function copyAndRedeemCode(code) {
  // Start copying while this page still has focus, and reserve the tab during
  // the click so browsers do not block it after the clipboard promise settles.
  const copying = navigator.clipboard.writeText(code);
  const tab = window.open('about:blank', '_blank');
  if (tab) tab.opener = null;
  try {
    await copying;
  } catch (error) {
    tab?.close();
    throw error;
  }
  if (tab) tab.location.replace(REDEEM_URL);
  return tab
    ? 'Code copied! Paste it on the redeem site.'
    : 'Code copied! Allow pop-ups or use the redeem link to continue.';
}
