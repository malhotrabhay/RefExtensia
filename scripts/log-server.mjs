// Receives debug events from the Extenxia extension (Options > Developer log) and appends them, one JSON
// object per line, to debug-logs/extenxia.jsonl. Listens on 127.0.0.1 only, so nothing leaves this computer.
// Run with: npm run logs
import { createServer } from 'node:http';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = 8787;
const file = resolve(dirname(fileURLToPath(import.meta.url)), '../debug-logs/extenxia.jsonl');
mkdirSync(dirname(file), { recursive: true });

createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.writeHead(204).end();
  if (req.method !== 'POST' || req.url !== '/log') return res.writeHead(404).end();
  let body = '';
  req.on('data', (chunk) => (body += chunk) && body.length > 100_000 && req.destroy());
  req.on('end', () => {
    try {
      const event = JSON.parse(body);
      appendFileSync(file, `${JSON.stringify(event)}\n`);
      const flag = event.phase === 'error' ? 'ERROR' : '     ';
      console.log(`${flag} ${event.time?.slice(11, 19)} ${event.category}/${event.phase} ${event.label ?? ''} ${event.message ?? ''}`);
      res.writeHead(204).end();
    } catch {
      res.writeHead(400).end();
    }
  });
}).listen(PORT, '127.0.0.1', () => console.log(`Extenxia log server: http://127.0.0.1:${PORT}/log -> ${file}\nTurn on Options > Developer log, then use the extension. Ctrl+C to stop.`));
