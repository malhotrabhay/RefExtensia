document.getElementById('grant').addEventListener('click', async () => {
  const msg = document.getElementById('msg');
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    msg.textContent = 'Microphone enabled. You can close this tab and tap the mic in Extenxia.';
  } catch {
    msg.textContent = 'Microphone access was blocked. Allow it in the site settings for this extension and try again.';
  }
});
