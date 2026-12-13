import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, open, readFile, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readGadgetInput } from '../../src/gadget';
import { withGadgetWriteLock } from './write-lock';

const sdkRoot = fileURLToPath(new URL('../../.local/reference/wong2-muse-client/', import.meta.url));
const sdkRevision = '1043c1687234593d1308245c62afcfe23be37b91';
const defaultDirectory = join(homedir(), '.config', 'cf-muse-channel', 'gadget');
const exportName = 'gadget-credentials.json';

async function exportCredentials(directory: string) {
  const [pairing, identity, sdkToken] = await Promise.all(
    ['pairing.json', 'identity.json', 'sdk_token'].map((name) => readFile(join(directory, name), 'utf8')),
  );
  const pairingData = JSON.parse(pairing);
  const body = JSON.stringify({ pairing: pairingData, identity: JSON.parse(identity), sdk_token: sdkToken.trim() }, null, 2) + '\n';
  await readGadgetInput(new Request('https://local.test/admin/gadget', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
  }));
  const path = join(directory, exportName);
  const temporary = path + '.' + randomUUID() + '.tmp';
  const file = await open(temporary, 'wx', 0o600);
  try {
    try { await file.writeFile(body); await file.sync(); }
    finally { await file.close(); }
    await rename(temporary, path);
  } finally { await unlink(temporary).catch(() => {}); }
  return { file: path, access_token_saved_at: typeof pairingData.access_token_saved_at === 'number' ? pairingData.access_token_saved_at : null };
}

// The SDK can also surface upstream text. Only report known local errors.
const pairingErrors = new Map([
  ['Invalid SDK token format', 'invalid_sdk_token_format'],
  ['Phone disconnected. Run cli pair to retry.', 'phone_disconnected'],
  ['Muse rejected the provisioned credentials or could not be reached', 'device_verification_failed'],
  ['Could not save pairing credentials', 'pairing_save_failed'],
  ['Pairing timed out after ten minutes', 'pairing_timeout'],
  ['Bluetooth helper closed before pairing completed', 'bluetooth_helper_closed'],
  ['Cannot reach Muse. Connect this Mac to the internet and retry.', 'muse_unreachable'],
  ['Pairing cancelled', 'pairing_cancelled'],
]);

async function main() {
  const { positionals, values } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      credentials: { type: 'string' },
      'sdk-token-file': { type: 'string' },
    },
  });
  const [command] = positionals;
  if (positionals.length !== 1 || !['pair', 'status', 'verify', 'refresh', 'export'].includes(command)
      || (values['sdk-token-file'] && command !== 'pair')) {
    console.error('Usage: bun extensions/gadget-token/cli.ts <pair|status|verify|refresh|export> [--credentials <directory>] [--sdk-token-file <path> (pair only)]');
    process.exitCode = 2;
    return;
  }

  const directory = values.credentials ?? defaultDirectory;
  let stage = 'load_sdk';
  try {
    if (command === 'export') {
      stage = 'acquire_refresh_lock';
      const exported = await withGadgetWriteLock(directory, async () => {
        stage = 'export';
        return exportCredentials(directory);
      });
      console.log(JSON.stringify({ ok: true, ...exported }));
      return;
    }
    const revision = execFileSync('git', ['-C', sdkRoot, 'rev-parse', 'HEAD'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (revision !== sdkRevision) throw new Error('Unexpected SDK revision');

    if (command === 'pair') {
      stage = 'acquire_refresh_lock';
      const exported = await withGadgetWriteLock(directory, async () => {
        stage = 'pair';
        const { runPairCommand } = await import(join(sdkRoot, 'examples/pair-command.ts'));
        await runPairCommand(directory, values['sdk-token-file']);
        stage = 'export';
        return exportCredentials(directory);
      }, true);
      console.log(JSON.stringify({ ok: true, paired: true, ...exported }));
      return;
    }

    const { loadCredentials, saveCredentials } = await import(join(sdkRoot, 'src/credentials.ts'));
    const { MuseAccount } = await import(join(sdkRoot, 'src/api.ts'));
    if (command === 'refresh') {
      stage = 'acquire_refresh_lock';
      const exported = await withGadgetWriteLock(directory, async () => {
        stage = 'load_pairing';
        const credentials = await loadCredentials(directory);
        stage = 'refresh';
        await new MuseAccount({ credentials, onCredentials: async (next: typeof credentials) => {
          stage = 'save_rotation';
          await saveCredentials(next, directory);
        } }).refresh();
        stage = 'export';
        return exportCredentials(directory);
      });
      console.log(JSON.stringify({ ok: true, refreshed: true, ...exported }));
      return;
    }

    stage = 'load_pairing';
    const credentials = await loadCredentials(directory);
    if (command === 'status') {
      console.log(JSON.stringify({
        ok: true, paired: true, sdk_token_present: Boolean(credentials.sdkToken),
        access_token_saved_at: credentials.savedAt ?? null,
        exported: await access(join(directory, exportName)).then(() => true, () => false),
      }));
      return;
    }

    stage = 'load_verifier';
    const { ProxyAgent } = await import('proxy-agent');
    const { MuseClient } = await import(join(sdkRoot, 'src/client.ts'));
    const agent = new ProxyAgent();
    try {
      stage = 'connect';
      // Disable SDK auto-refresh so this probe never rotates a shared pairing.
      const client = await MuseClient.connect({
        credentials: { ...credentials, refreshToken: '' }, noiseAgent: agent,
      });
      try {
        stage = 'subscribe';
        const subscription = await client.subscribe({ signal: AbortSignal.timeout(15000) });
        subscription.close();
      } finally {
        client.close();
      }
      console.log(JSON.stringify({ ok: true, vm_discovered: true, noise_connected: true, subscription_accepted: true }));
    } finally {
      agent.destroy();
    }
  } catch (error) {
    if (stage === 'load_sdk') console.error('Install the pinned SDK as described in extensions/gadget-token/README.md.');
    if (stage === 'load_verifier') console.error('Install the local verifier dependencies as described in extensions/gadget-token/README.md.');
    if (stage === 'save_rotation') console.error('Muse rotated the token, but the local save failed. Re-pair if the previous refresh token was invalidated.');
    const status = (error as { status?: unknown })?.status;
    const code = (error as { code?: unknown })?.code;
    const reason = stage === 'pair' && error instanceof Error ? pairingErrors.get(error.message) : undefined;
    console.error(JSON.stringify({ ok: false, stage,
      ...(reason ? { reason } : {}),
      ...(typeof status === 'number' ? { upstream_status: status } : {}),
      ...(code === 'ENOENT' || code === 'EEXIST' || code === 'EACCES' ? { code } : {}),
    }));
    process.exitCode = 1;
  }
}

main().catch(() => {
  console.error('Invalid command arguments. Run without arguments for usage.');
  process.exitCode = 2;
});
