// Permission requests must come from a user gesture in an extension page.
const pattern = new URLSearchParams(location.search).get('pattern') || '';
document.getElementById('msg').textContent = `Extenxia needs permission to read and control ${pattern.replace('/*', '')}.`;

const request = async (origins) => {
  await chrome.permissions.request({ origins }).catch(() => {});
  window.close(); // the background resolves the pending task when this window closes
};
document.getElementById('site').addEventListener('click', () => request([pattern]));
document.getElementById('all').addEventListener('click', () => request(['<all_urls>']));
document.getElementById('no').addEventListener('click', () => window.close());
