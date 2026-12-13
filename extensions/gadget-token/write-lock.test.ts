import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withGadgetWriteLock } from './write-lock';

test('current Gadget writers are serialized and process death releases their lock', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'gadget-test-'));
  const directory = join(fixture, 'gadget');
  await mkdir(directory);
  const modulePath = new URL('./write-lock.ts', import.meta.url).pathname;
  const subprocess = Bun.spawn([process.execPath, '-e',
    `import { withGadgetWriteLock } from ${JSON.stringify(modulePath)};
     await withGadgetWriteLock(process.argv.at(-1), async () => {
       console.log('locked');
       await new Promise(() => setInterval(() => {}, 1_000));
     });`,
    directory], {stdout:'pipe', stderr:'inherit'});
  try {
    const stream = subprocess.stdout.getReader();
    const { value, done } = await stream.read();
    stream.releaseLock();
    expect(done).toBe(false);
    expect(new TextDecoder().decode(value)).toContain('locked');
    await expect(withGadgetWriteLock(directory, async () => 'cannot run')).rejects.toMatchObject({ code: 'EEXIST' });
    await rename(directory, join(fixture, 'gadget-backup'));
    await mkdir(directory);
    await expect(withGadgetWriteLock(directory, async () => 'still cannot run')).rejects.toMatchObject({ code: 'EEXIST' });
    subprocess.kill('SIGKILL');
    await subprocess.exited;
    expect(await withGadgetWriteLock(directory, async () => 'next writer')).toBe('next writer');
    await writeFile(join(directory, 'pair.lock'), String(subprocess.pid), { mode: 0o600 });
    expect(await withGadgetWriteLock(directory, async () => 'recover legacy writer')).toBe('recover legacy writer');
  } finally {
    if (subprocess.exitCode === null && subprocess.signalCode === null) subprocess.kill('SIGKILL');
    await subprocess.exited;
    await rm(fixture, {recursive:true, force:true});
  }
});

test('a legacy PID that is still alive blocks a current writer', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'gadget-legacy-test-'));
  const directory = join(fixture, 'gadget');
  await mkdir(directory);
  try {
    await writeFile(join(directory, 'pair.lock'), String(process.pid), { mode: 0o600 });
    await expect(withGadgetWriteLock(directory, async () => 'cannot run')).rejects.toMatchObject({ code: 'EEXIST' });
  } finally {
    await rm(fixture, {recursive:true, force:true});
  }
});
