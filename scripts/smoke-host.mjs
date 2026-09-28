// Foreground harness: starts a local host, checks registered tools, and always
// terminates its child process tree. No model requests or journal writes.
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';

const reserve = createServer();
reserve.listen(0, '127.0.0.1');
await once(reserve, 'listening');
const port = reserve.address().port;
await new Promise(resolve => reserve.close(resolve));
const child = spawn('opencode', ['serve', '--hostname', '127.0.0.1', '--port', String(port)], {
  shell: process.platform === 'win32', stdio: ['ignore', 'pipe', 'pipe'],
});
let output = '';
child.stdout.on('data', d => { output += d; });
child.stderr.on('data', d => { output += d; });
let launchError;
child.on('error', error => { launchError = error; });
try {
  const deadline = Date.now() + 45000;
  let ids;
  while (Date.now() < deadline) {
    if (launchError) throw launchError;
    if (child.exitCode !== null) throw Error(`Host exited: ${output}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/experimental/tool/ids?directory=${encodeURIComponent(process.cwd())}`, { signal: AbortSignal.timeout(3000) });
      if (response.ok) { ids = await response.json(); break; }
    } catch { /* startup in progress */ }
    await new Promise(resolve => setTimeout(resolve, 400));
  }
  const expected = ['journal_write', 'journal_search', 'journal_read', 'journal_status'];
  if (!Array.isArray(ids) || expected.some(id => !ids.includes(id))) throw Error(`Journal tools absent from host registry: ${JSON.stringify(ids)}\n${output}`);
  console.log(JSON.stringify({ ok: true, registeredTools: expected, modelCalls: 0 }));
} finally {
  if (child.pid && child.exitCode === null) {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      await once(killer, 'exit');
    } else child.kill('SIGTERM');
    if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
  }
}
