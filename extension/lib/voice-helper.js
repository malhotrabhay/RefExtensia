// Talks to the optional native voice helper (extension/native-helper) over Chrome Native Messaging.

export const HELPER_HOST = 'com.extenxia.voice_helper';

function friendly(error) {
  const message = error?.message || String(error);
  if (/not found|forbidden/i.test(message)) {
    return new Error('The voice helper is not installed for this browser. Download and run the installer from Extenxia options.');
  }
  if (/exited/i.test(message)) {
    return new Error('The voice helper stopped unexpectedly. Run the installer again to repair it.');
  }
  return error instanceof Error ? error : new Error(message);
}

export function hasNativeMessaging() {
  return typeof chrome.runtime?.sendNativeMessage === 'function';
}

/** One request, one reply. Commands: status, start, stop, remove-models. */
export async function helperCommand(cmd) {
  if (!hasNativeMessaging()) throw new Error('Allow the native voice helper in Extenxia options first.');
  let res;
  try {
    res = await chrome.runtime.sendNativeMessage(HELPER_HOST, { cmd });
  } catch (error) {
    throw friendly(error);
  }
  if (!res?.ok) throw new Error(res?.error || 'The voice helper did not respond.');
  return res;
}

/** Long-running command with progress messages (download). Resolves with the final result message. */
export function helperStream(cmd, onProgress) {
  if (!hasNativeMessaging()) return Promise.reject(new Error('Allow the native voice helper in Extenxia options first.'));
  return new Promise((resolve, reject) => {
    const port = chrome.runtime.connectNative(HELPER_HOST);
    let done = false;
    port.onMessage.addListener((msg) => {
      if (msg?.type === 'progress') return onProgress?.(msg);
      done = true;
      port.disconnect();
      if (msg?.ok) resolve(msg);
      else reject(new Error(msg?.error || 'The voice helper failed.'));
    });
    port.onDisconnect.addListener(() => {
      if (!done) reject(friendly(chrome.runtime.lastError ?? new Error('The voice helper exited.')));
    });
    port.postMessage({ cmd });
  });
}
