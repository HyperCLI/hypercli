// Loaded only on Windows. The publisher holds the only long-lived handle.
import koffi from 'koffi';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';

const kernel = koffi.load('kernel32.dll');
const create = kernel.func('void * __stdcall CreateJobObjectW(void *, const char16_t *)');
const open = kernel.func('void * __stdcall OpenJobObjectW(uint32_t, int, const char16_t *)');
const set = kernel.func('int __stdcall SetInformationJobObject(void *, int, void *, uint32_t)');
const query = kernel.func('int __stdcall QueryInformationJobObject(void *, int, void *, uint32_t, void *)');
const assign = kernel.func('int __stdcall AssignProcessToJobObject(void *, void *)');
const current = kernel.func('void * __stdcall GetCurrentProcess()');
const terminate = kernel.func('int __stdcall TerminateJobObject(void *, uint32_t)');
const close = kernel.func('int __stdcall CloseHandle(void *)');
const basicLimits = koffi.struct({
  processTime: 'int64_t', jobTime: 'int64_t', flags: 'uint32_t',
  minimumWorkingSet: 'size_t', maximumWorkingSet: 'size_t', activeLimit: 'uint32_t',
  affinity: 'uintptr_t', priority: 'uint32_t', scheduling: 'uint32_t',
});
const limits = koffi.struct({
  basic: basicLimits, io: koffi.array('uint64_t', 6), memory: koffi.array('size_t', 4),
});

export function createJob() {
  const name = `Local\\hypercli-${randomUUID()}`;
  const handle = create(null, name);
  if (!handle) throw new Error('Cannot create Windows job');
  const info = Buffer.alloc(koffi.sizeof(limits));
  info.writeUInt32LE(0x2000, koffi.offsetof(basicLimits, 'flags')); // KILL_ON_JOB_CLOSE
  if (!set(handle, 9 /* ExtendedLimitInformation */, info, info.length)) {
    close(handle);
    throw new Error('Cannot configure Windows job');
  }
  return {
    name,
    async stop() {
      try {
        if (!terminate(handle, 1)) throw new Error('Cannot terminate Windows job');
        // BASIC_ACCOUNTING_INFORMATION: four LARGE_INTEGERs then four DWORDs.
        const accounting = Buffer.alloc(48);
        const deadline = performance.now() + 5000;
        for (;;) {
          if (!query(handle, 1, accounting, accounting.length, null)) throw new Error('Cannot query Windows job');
          if (accounting.readUInt32LE(40) === 0) return; // ActiveProcesses
          if (performance.now() >= deadline) throw new Error('Windows job teardown unconfirmed');
          await delay(10);
        }
      } finally { close(handle); }
    },
  };
}

/** Run by the inert SDK worker before spawn. No PID lookup or attach-after-spawn race. */
export function joinJob(name: string) {
  const handle = open(1 /* JOB_OBJECT_ASSIGN_PROCESS */, 0, name);
  if (!handle) throw new Error('Publisher job unavailable');
  try {
    if (!assign(handle, current())) throw new Error('Cannot enter publisher job');
  } finally { close(handle); }
}
