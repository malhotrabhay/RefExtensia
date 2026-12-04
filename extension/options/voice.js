// Voice engine section of the options page: tradeoff table, in-browser model download and the
// native helper's install / download / start / stop flow.
import { BROWSER_VOICES, MODEL_HOSTS, downloadBrowserVoice, isBrowserVoiceDownloaded, removeBrowserVoice } from '../lib/browser-tts.js';
import { buildInstaller, installerKind } from '../lib/installer.js';
import { hasNativeMessaging, helperCommand, helperStream } from '../lib/voice-helper.js';

const $ = (id) => document.getElementById(id);
const NATIVE = { permissions: ['nativeMessaging'] };
const mb = (bytes) => `${(bytes / 1e6).toFixed(0)} MB`;

function setStatus(el, text, isError = false) {
  el.textContent = text;
  el.classList.toggle('error', isError);
}

function busy(buttons, on) {
  for (const b of buttons) b.disabled = on;
}

// Aggregates per-file progress events into one bar.
function progressTracker(bar, label) {
  const files = new Map();
  bar.hidden = false;
  bar.value = 0;
  return ({ file, loaded, total }) => {
    if (total) files.set(file, { loaded, total });
    let loadedSum = 0;
    let totalSum = 0;
    for (const f of files.values()) {
      loadedSum += f.loaded;
      totalSum += f.total;
    }
    if (totalSum) bar.value = loadedSum / totalSum;
    label(totalSum ? `Downloading ${file}… ${mb(loadedSum)} of ${mb(totalSum)}` : `Downloading ${file}…`);
  };
}

function syncEngine() {
  const engine = $('voiceEngine').value;
  for (const cell of document.querySelectorAll('.tradeoffs [data-engine]')) cell.classList.toggle('selected', cell.dataset.engine === engine);
  for (const name of ['browser', 'helper', 'server']) $(`voice-${name}`).hidden = engine !== name;
  $('voiceOptions').hidden = engine === 'system';
  if (engine === 'browser') refreshBrowser();
  if (engine === 'helper') refreshHelper();
}

// ---------- in-browser engine ----------

async function refreshBrowser() {
  const downloaded = await isBrowserVoiceDownloaded($('ttsVoice').value);
  setStatus($('browserStatus'), downloaded ? 'Voice model is downloaded and ready.' : 'Voice model is not downloaded yet.');
  $('browserRemove').disabled = !downloaded;
}

$('browserDownload').addEventListener('click', async () => {
  const buttons = [$('browserDownload'), $('browserRemove')];
  busy(buttons, true);
  const status = $('browserStatus');
  try {
    if (!(await chrome.permissions.request(MODEL_HOSTS))) {
      throw new Error('Extenxia needs access to huggingface.co to download the voice model.');
    }
    const onProgress = progressTracker($('browserProgress'), (text) => setStatus(status, text));
    const selected = $('ttsVoice').value;
    await downloadBrowserVoice({ voices: [selected, ...BROWSER_VOICES.filter((v) => v !== selected)], onProgress });
    setStatus(status, 'Voice model is downloaded and ready. It runs on this device.');
  } catch (error) {
    setStatus(status, error?.message || String(error), true);
  } finally {
    $('browserProgress').hidden = true;
    busy(buttons, false);
    if (!status.classList.contains('error')) refreshBrowser();
  }
});

$('browserRemove').addEventListener('click', async () => {
  await removeBrowserVoice();
  refreshBrowser();
});

// ---------- native helper ----------

const helperButtons = () => [$('helperCheck'), $('helperDownload'), $('helperStart'), $('helperStop'), $('helperRemove')];

async function refreshHelper() {
  const allowed = await chrome.permissions.contains(NATIVE);
  $('helperAllow').disabled = allowed;
  $('helperAllowStatus').textContent = allowed ? 'Allowed.' : '';
  const { os } = await chrome.runtime.getPlatformInfo();
  const kind = installerKind(os);
  $('helperInstaller').disabled = !kind;
  $('helperInstallHint').textContent = !kind
    ? 'The native helper is not available on this operating system. Use the in-browser voice instead.'
    : kind.kind === 'ps1'
      ? `Then open PowerShell and run: powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\\Downloads\\${kind.file}". It needs internet access and takes a few minutes.`
      : `Then open Terminal and run: sh ~/Downloads/${kind.file}. It needs internet access and takes a few minutes.`;
  for (const b of helperButtons()) b.disabled = !allowed || !hasNativeMessaging();
  if (allowed && hasNativeMessaging()) await checkHelper({ quiet: true });
}

async function checkHelper({ quiet = false } = {}) {
  const status = $('helperStatus');
  try {
    const res = await helperCommand('status');
    $('helperDownload').disabled = res.models;
    $('helperStart').disabled = !res.models || res.running;
    $('helperStop').disabled = !res.running;
    $('helperRemove').disabled = !res.models;
    setStatus(
      status,
      !res.models
        ? `Helper installed in ${res.home}. Next, download the voice model.`
        : res.running
          ? 'Helper is installed, the model is downloaded, and the voice server is running.'
          : 'Helper is ready. Extenxia starts it automatically when it speaks.',
    );
  } catch (error) {
    for (const b of helperButtons().slice(1)) b.disabled = true;
    setStatus(status, quiet ? 'Helper not found yet. Download and run the installer, then click "Check helper".' : error.message, !quiet);
  }
}

$('helperAllow').addEventListener('click', async () => {
  const granted = await chrome.permissions.request(NATIVE);
  if (!granted) setStatus($('helperStatus'), 'Permission was not granted, so Extenxia cannot talk to the helper.', true);
  // A newly granted API is not always exposed to an already-open page.
  if (granted && !hasNativeMessaging()) return location.reload();
  refreshHelper();
});

$('helperInstaller').addEventListener('click', async () => {
  try {
    const { os } = await chrome.runtime.getPlatformInfo();
    const { kind, file } = installerKind(os);
    const read = async (name) => (await fetch(chrome.runtime.getURL(`native-helper/${name}`))).text();
    const [template, hostPy, serverPy] = await Promise.all([read(`install.${kind}`), read('host.py'), read('tts_server.py')]);
    const script = buildInstaller(template, kind, { extensionId: chrome.runtime.id, hostPy, serverPy });
    const link = Object.assign(document.createElement('a'), {
      href: URL.createObjectURL(new Blob([script], { type: 'text/plain' })),
      download: file,
    });
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
    setStatus($('helperStatus'), `Saved ${file}. Run it as shown above, then click "Check helper".`);
  } catch (error) {
    setStatus($('helperStatus'), error?.message || String(error), true);
  }
});

$('helperCheck').addEventListener('click', () => checkHelper());

$('helperDownload').addEventListener('click', async () => {
  busy(helperButtons(), true);
  const status = $('helperStatus');
  try {
    await helperStream('download', progressTracker($('helperProgress'), (text) => setStatus(status, text)));
    setStatus(status, 'Voice model downloaded. Starting the helper…');
    await helperCommand('start');
  } catch (error) {
    setStatus(status, error?.message || String(error), true);
  } finally {
    $('helperProgress').hidden = true;
    busy(helperButtons(), false);
  }
  if (!status.classList.contains('error')) checkHelper();
});

for (const [id, cmd] of [['helperStart', 'start'], ['helperStop', 'stop'], ['helperRemove', 'remove-models']]) {
  $(id).addEventListener('click', async () => {
    busy(helperButtons(), true);
    try {
      await helperCommand(cmd);
      await checkHelper();
    } catch (error) {
      setStatus($('helperStatus'), error?.message || String(error), true);
      busy(helperButtons(), false);
    }
  });
}

$('voiceEngine').addEventListener('change', syncEngine);
$('ttsVoice').addEventListener('change', () => $('voiceEngine').value === 'browser' && refreshBrowser());
syncEngine();
