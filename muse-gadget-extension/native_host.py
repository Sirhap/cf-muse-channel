"""Bridge the extension to the local Gadget CLI without returning credential values."""

import fcntl
import json
import os
from pathlib import Path
import re
import signal
import stat
import struct
import subprocess
import sys
import tempfile
import threading


ROOT = Path(__file__).resolve().parents[1]
APP = Path.home() / '.config' / 'cf-muse-channel'
PAIRING_DIR = APP / 'gadget'
EXPORT_FILE = PAIRING_DIR / 'gadget-credentials.json'
SDK_FORMAT = re.compile(r'mgst_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]\Z')
ACTIONS = {'pair', 'status', 'verify', 'refresh', 'export', 'reveal'}
SAFE_REASONS = {
    'invalid_sdk_token_format', 'phone_disconnected', 'device_verification_failed', 'pairing_save_failed',
    'pairing_timeout', 'bluetooth_helper_closed', 'muse_unreachable', 'pairing_cancelled',
}
PAIRING_PROGRESS = {
    'Phone connected.': '手机已通过蓝牙连接。',
    'Encrypted pairing handshake started.': '正在进行蓝牙握手…',
    'App consent received; waiting for device credentials.': '手机已确认。Wi-Fi 选「使用当前连接」，等待 Muse 下发设备凭证。',
    'Device credentials verified and saved.': 'Muse 已确认设备凭证，正在生成 JSON。',
}


def send(event, **fields):
    raw = json.dumps({'event': event, **fields}, ensure_ascii=False).encode()
    sys.stdout.buffer.write(struct.pack('=I', len(raw)) + raw)
    sys.stdout.buffer.flush()


def read_request():
    header = sys.stdin.buffer.read(4)
    if len(header) != 4:
        raise ValueError('Invalid message header')
    size, = struct.unpack('=I', header)
    if not 0 < size <= 16_384:
        raise ValueError('Invalid message size')
    return json.loads(sys.stdin.buffer.read(size))


def stop_on_disconnect():
    # Each connection carries one operation. Closing the extension tab cancels it.
    os.read(sys.stdin.fileno(), 1)
    os.kill(os.getpid(), signal.SIGTERM)


def pairing_progress(line):
    match = re.fullmatch(r'Advertising (MuseGadget[0-9A-F]{6}); waiting for the phone\.', line)
    if match:
        return f'已开始广播 {match[1]}。请在 Muse 手机 App 的「设置 → 设备 → 添加设备」中选择它。'
    return PAIRING_PROGRESS.get(line)


def run_cli(action, config, sdk_token, directory=PAIRING_DIR):
    args = [config['bun'], str(ROOT / 'extensions/gadget-token/cli.ts'), action]
    if directory != PAIRING_DIR:
        args += ['--credentials', str(directory)]
    process = None
    with tempfile.TemporaryDirectory(prefix='muse-gadget-') as tmp:
        if sdk_token:
            token_file = Path(tmp) / 'sdk_token'
            with os.fdopen(os.open(token_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as file:
                file.write(sdk_token)
            args += ['--sdk-token-file', str(token_file)]
        try:
            env = {**os.environ, **config.get('proxy', {})}
            process = subprocess.Popen(args, cwd=ROOT, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                       stderr=subprocess.STDOUT, text=True, env=env)
            result = {}
            for line in process.stdout:
                line = line.strip()
                if action == 'pair' and (message := pairing_progress(line)):
                    send('progress', text=message)
                if line.startswith('{'):
                    try:
                        result = json.loads(line)
                    except ValueError:
                        continue
            code = process.wait()
        finally:
            if process is not None and process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
            if process is not None:
                process.stdout.close()

    if action == 'status' and result.get('stage') == 'load_pairing' and result.get('code') == 'ENOENT':
        return {'ok': True, 'paired': False}
    if code == 0 and result.get('ok') is True:
        return {'ok': True, 'paired': True, 'exported': (directory / EXPORT_FILE.name).is_file(), 'file': bool(result.get('file')),
                **({'access_token_saved_at': result['access_token_saved_at']} if 'access_token_saved_at' in result else {})}
    reason = result.get('reason')
    if reason not in SAFE_REASONS:
        stage = result.get('stage')
        reason = 'already_running' if stage == 'acquire_refresh_lock' and result.get('code') == 'EEXIST' else f'{stage}_failed'
    response = {'ok': False, 'reason': reason}
    if isinstance(result.get('upstream_status'), int):
        response['upstream_status'] = result['upstream_status']
    return response


def legacy_writer_unresolved(directory):
    try:
        fd = os.open(directory / 'pair.lock', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return False
    except OSError:
        return True
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or not 1 <= info.st_size <= 32:
            return True
        content = os.read(fd, 32).strip()
        if not content.isdigit():
            return True
        pid = int(content)
        if not 1 <= pid <= 0x7fff_ffff:
            return True
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except OSError:
        return True
    finally:
        os.close(fd)
    return True


def replace_pairing(config, sdk_token):
    # The same sibling inode is held by standalone pair/refresh/export and
    # remains stable while the credential directory itself is replaced.
    lock_path = PAIRING_DIR.parent / ('.' + PAIRING_DIR.name + '.gadget-write.lock')
    with os.fdopen(os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600), 'r+b') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return {'ok': False, 'reason': 'already_running'}
        if not stat.S_ISREG(os.fstat(lock.fileno()).st_mode) or legacy_writer_unresolved(PAIRING_DIR):
            return {'ok': False, 'reason': 'already_running'}
        return replace_pairing_locked(config, sdk_token)


def replace_pairing_locked(config, sdk_token):
    with tempfile.TemporaryDirectory(prefix='gadget-next-', dir=APP) as temporary:
        candidate = Path(temporary) / 'gadget'
        result = run_cli('pair', config, sdk_token or (PAIRING_DIR / 'sdk_token').read_text().strip(), candidate)
        if not result['ok']:
            return result
        backup = Path(tempfile.mkdtemp(prefix='gadget-backup-', dir=APP))
        previous_handler = signal.signal(signal.SIGTERM, signal.SIG_IGN)
        try:
            PAIRING_DIR.rename(backup / 'gadget')
            try:
                candidate.rename(PAIRING_DIR)
            except OSError:
                (backup / 'gadget').rename(PAIRING_DIR)
                return {'ok': False, 'reason': 'pairing_replace_failed'}
        finally:
            signal.signal(signal.SIGTERM, previous_handler)
        return result


def main():
    config = json.loads((APP / 'gadget-extension.json').read_text())
    if len(sys.argv) < 2 or sys.argv[1] != config['origin']:
        return
    message = read_request()
    action = message.get('action')
    sdk_token = message.get('sdk_token') or ''
    replace = message.get('replace', False)
    if action not in ACTIONS or not isinstance(sdk_token, str) or not isinstance(replace, bool) or ((sdk_token or replace) and action != 'pair'):
        send('result', ok=False, reason='invalid_operation')
        return
    if sdk_token and not SDK_FORMAT.fullmatch(sdk_token):
        send('result', ok=False, reason='invalid_sdk_token_format')
        return
    if action == 'pair' and not sdk_token and not (PAIRING_DIR / 'sdk_token').is_file():
        send('result', ok=False, reason='sdk_token_required')
        return
    threading.Thread(target=stop_on_disconnect, daemon=True).start()
    if action == 'reveal':
        ok = EXPORT_FILE.is_file() and subprocess.run(['/usr/bin/open', '-R', EXPORT_FILE], capture_output=True).returncode == 0
        send('result', ok=ok, reason=None if ok else 'file_unavailable')
        return
    with os.fdopen(os.open(APP / 'gadget-extension.lock', os.O_WRONLY | os.O_CREAT, 0o600), 'w') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            send('result', ok=False, reason='already_running')
            return
        result = replace_pairing(config, sdk_token) if replace else run_cli(action, config, sdk_token)
    send('result', **result)


def stop(_signum, _frame):
    raise SystemExit(0)


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, stop)
    try:
        main()
    except (BrokenPipeError, KeyboardInterrupt):
        pass
    except Exception:
        try:
            send('result', ok=False, reason='helper_failed')
        except BrokenPipeError:
            pass
