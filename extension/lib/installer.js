// Builds the one-time native helper installer from the templates in extension/native-helper.

const TERMINATORS = {
  sh: [/^EXTENXIA_HOST_PY$/m, /^EXTENXIA_SERVER_PY$/m],
  ps1: [/^'@/m],
};

export function installerKind(os) {
  if (os === 'win') return { kind: 'ps1', file: 'extenxia-voice-helper.ps1' };
  if (os === 'mac' || os === 'linux') return { kind: 'sh', file: 'extenxia-voice-helper.sh' };
  return null; // ChromeOS and others cannot run native helpers
}

export function buildInstaller(template, kind, { extensionId, hostPy, serverPy }) {
  if (!/^[a-p]{32}$/.test(extensionId)) throw new Error(`Unexpected extension ID: ${extensionId}`);
  for (const source of [hostPy, serverPy]) {
    // Embedded files must not end the heredoc / here-string early.
    if (TERMINATORS[kind].some((pattern) => pattern.test(source))) throw new Error('Helper source cannot be embedded safely.');
  }
  return template
    .replaceAll('__EXTENSION_ID__', () => extensionId)
    .replace('__HOST_PY__', () => hostPy.trimEnd())
    .replace('__SERVER_PY__', () => serverPy.trimEnd());
}
