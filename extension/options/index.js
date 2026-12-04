import { DEFAULTS, loadSettings, parseServerCredentials, saveSettings } from '../lib/settings.js';
import { prepareChromeBuiltIn } from '../lib/llm.js';

const $ = (id) => document.getElementById(id);
const fields = Object.keys(DEFAULTS);
const ALL = { origins: ['<all_urls>'] };

const settings = await loadSettings();
for (const key of fields) {
  if (key === 'apiKey') continue;
  const el = $(key);
  if (!el) continue;
  if (el.type === 'checkbox') el.checked = settings[key];
  else el.value = settings[key];
}
$('apiKey').value = settings.apiKey;
await import('./voice.js');

function syncModelOptions() {
  const provider = $('provider').value;
  $('chromeBuiltIn').hidden = provider !== 'chrome';
  $('server').hidden = provider !== 'openai';
  $('training').hidden = provider !== 'training';
  $('credentials').hidden = provider === 'chrome';
  $('trainingDisclosure').hidden = provider !== 'training';
  $('apiKeyLabel').textContent = provider === 'training' ? 'Participant bearer token' : 'API key (optional)';
  $('visionSettings').hidden = provider === 'chrome';
  const visionModel = provider === 'openai' || (provider === 'training' && $('trainingModel').value === 'qwen2-vl-7b');
  $('useScreenshots').disabled = provider === 'chrome' || (provider === 'training' && !visionModel);
  if ($('useScreenshots').disabled) $('useScreenshots').checked = false;
  $('visionHint').textContent = $('useScreenshots').disabled
    ? 'Select Qwen2-VL-7B to send page screenshots to the hosted API.'
    : 'Screenshots may contain sensitive page information; they are only sent when this option is enabled.';
}
$('provider').addEventListener('change', syncModelOptions);
$('trainingModel').addEventListener('change', syncModelOptions);
$('tokenFile').addEventListener('change', async () => {
  const file = $('tokenFile').files[0];
  if (!file) return;
  try {
    $('apiKey').value = (await file.text()).trim();
    $('status').textContent = 'Token loaded; save settings to use it.';
  } catch (error) {
    $('status').textContent = `Could not read token file: ${error.message}`;
  } finally {
    $('tokenFile').value = '';
  }
});
$('serverCredentialsFile').addEventListener('change', async () => {
  const file = $('serverCredentialsFile').files[0];
  if (!file) return;
  try {
    const found = parseServerCredentials(await file.text());
    if (!found.baseUrl && !found.apiKey) throw new Error('no endpoint or API key found');
    for (const key of ['baseUrl', 'apiKey', 'model']) if (found[key]) $(key).value = found[key];
    const missing = $('model').value ? '' : ' Enter the model (deployment) name,';
    $('status').textContent = `Loaded ${[found.baseUrl && 'endpoint', found.apiKey && 'API key'].filter(Boolean).join(' and ')}.${missing} then save settings.`;
  } catch (error) {
    $('status').textContent = `Could not read credentials file: ${error.message}`;
  } finally {
    $('serverCredentialsFile').value = '';
  }
});
syncModelOptions();

$('prepareChromeModel').addEventListener('click', async () => {
  const button = $('prepareChromeModel');
  const status = $('chromeModelStatus');
  button.disabled = true;
  status.textContent = 'Preparing Chrome built-in model…';
  try {
    const availability = await prepareChromeBuiltIn({
      onProgress: (loaded) => {
        status.textContent = `Downloading model… ${Math.round(loaded * 100)}%`;
      },
    });
    status.textContent = availability === 'available'
      ? 'Chrome built-in model is ready.'
      : 'Model download complete. You can now use the Chrome built-in provider.';
  } catch (error) {
    status.textContent = error?.message || String(error);
  } finally {
    button.disabled = false;
  }
});

async function refreshAccess() {
  const has = await chrome.permissions.contains(ALL);
  $('allSites').textContent = has ? 'Revoke access to all sites' : 'Allow access to all sites';
  $('allSites').dataset.granted = String(has);
}
$('allSites').addEventListener('click', async () => {
  if ($('allSites').dataset.granted === 'true') await chrome.permissions.remove(ALL);
  else await chrome.permissions.request(ALL);
  refreshAccess();
});
refreshAccess();

$('save').addEventListener('click', async () => {
  const next = { ...DEFAULTS };
  for (const key of fields) {
    const el = $(key);
    if (!el) continue;
    if (key === 'apiKey') {
      next[key] = el.value.trim();
      continue;
    }
    next[key] = el.type === 'checkbox' ? el.checked : el.type === 'number' ? Number(el.value) || DEFAULTS[key] : el.value.trim();
  }
  await saveSettings(next);
  $('status').textContent = 'Saved';
  setTimeout(() => ($('status').textContent = ''), 1500);
});
