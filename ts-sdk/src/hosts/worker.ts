// Private Node worker packaged beside operation.js, never a CLI entry point.
// The parent keeps the group leader alive until it has fenced the whole group.
import { spawn } from 'node:child_process';
import { closeSync } from 'node:fs';
import { constants } from 'node:os';

process.once('disconnect', () => {
  if (process.platform !== 'win32') process.kill(-process.pid, 'SIGKILL');
  process.exit(1); // On Windows loss of the publisher's last job handle fences the job.
});
process.once('message', async ({ argv, job }: { argv: string[]; job?: string }) => {
  try {
    if (process.platform === 'win32') {
      if (!job) throw new Error('Missing Windows job');
      (await import('./windows-job.js')).joinJob(job);
    }
    const child = spawn(argv[0], argv.slice(1), { shell: false, windowsHide: true, stdio: 'inherit' });
    // The target owns its stdin. The worker must not keep an unread pipe alive.
    closeSync(0);
    child.once('error', () => process.send?.({ failed: true }));
    child.once('exit', (code, sig) => {
      const exit = code === null ? (sig ? -constants.signals[sig] : null) : code | 0;
      process.send?.({ exit });
    });
  } catch { process.send?.({ failed: true }); }
});
