import { dlopen, FFIType } from 'bun:ffi';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

const LOCK_EX = 2;
const LOCK_NB = 4;

function busy(): Error {
  return Object.assign(new Error('Gadget credential directory is locked'), { code: 'EEXIST' });
}

async function rejectActiveLegacyWriter(directory: string): Promise<void> {
  // Older builds published a PID in pair.lock. Read it conservatively and
  // never unlink a pathname another program might still own.
  const legacy = await open(join(directory, 'pair.lock'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
  if (!legacy) return;
  try {
    const metadata = await legacy.stat();
    if (!metadata.isFile() || metadata.size < 1 || metadata.size > 32) throw busy();
    const buffer = Buffer.alloc(32);
    const { bytesRead } = await legacy.read(buffer);
    const pid = Number(buffer.subarray(0, bytesRead).toString('utf8').trim());
    if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fff_ffff) throw busy();
    try { process.kill(pid, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
      throw busy();
    }
    throw busy();
  } finally {
    await legacy.close();
  }
}

/** An advisory, process-lifetime lock. Never unlink its persistent inode. */
export async function withGadgetWriteLock<T>(directory: string, operation: () => Promise<T>, create = false): Promise<T> {
  const absolute = resolve(directory);
  const parent = dirname(absolute);
  if (create) await mkdir(parent, { recursive: true, mode: 0o700 });
  // The native extension replaces the credential directory with rename. The
  // lock's inode must stay in the parent and be shared across that replacement.
  const lockPath = join(await realpath(parent), '.' + basename(absolute) + '.gadget-write.lock');
  const library = process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib'
    : process.platform === 'linux' ? 'libc.so.6' : null;
  if (!library) throw new Error('Gadget credential locking requires macOS or glibc Linux');
  const libc = dlopen(library, { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
  try {
    const lock = await open(lockPath,
      constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      if (!(await lock.stat()).isFile() || libc.symbols.flock(lock.fd, LOCK_EX | LOCK_NB) !== 0) throw busy();
      if (create) await mkdir(absolute, { recursive: true, mode: 0o700 });
      if (!(await lstat(absolute)).isDirectory()) throw new Error('Expected a Gadget credential directory');
      await rejectActiveLegacyWriter(absolute);
      return await operation();
    } finally {
      // The kernel releases this when the descriptor closes, including after SIGKILL.
      await lock.close();
    }
  } finally {
    libc.close();
  }
}
