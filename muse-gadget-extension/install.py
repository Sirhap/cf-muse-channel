"""Set up the pinned SDK and register the local native host on macOS."""

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile


ROOT = Path(__file__).resolve().parents[1]
SDK = ROOT / '.local/reference/wong2-muse-client'
TOOL = ROOT / 'extensions/gadget-token'
REVISION = '1043c1687234593d1308245c62afcfe23be37b91'
HOST = 'com.sirhap.muse_gadget'
APP = Path.home() / '.config/cf-muse-channel'
BROWSERS = {
    'edge': 'Microsoft Edge',
    'chrome': 'Google/Chrome',
    'chrome-for-testing': 'Google/ChromeForTesting',
}
PROXY_KEYS = ('http_proxy', 'https_proxy', 'wss_proxy', 'all_proxy', 'no_proxy')


def write_private(path, content, mode=0o600):
    path.parent.mkdir(parents=True, exist_ok=True)
    handle, temporary = tempfile.mkstemp(prefix='.' + path.name + '.', dir=path.parent)
    try:
        with os.fdopen(handle, 'w') as output:
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
            os.fchmod(output.fileno(), mode)
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def install_sdk(bun):
    if not SDK.is_dir():
        SDK.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(['git', 'clone', 'https://github.com/wong2/muse-client.git', str(SDK)], check=True)
        subprocess.run(['git', '-C', SDK, 'checkout', '--detach', REVISION], check=True)
    revision = subprocess.check_output(['git', '-C', SDK, 'rev-parse', 'HEAD'], text=True).strip()
    if revision != REVISION:
        raise SystemExit(f'SDK revision differs. Review the checkout at {SDK}.')
    for name in ('sdk-https-preflight.patch', 'sdk-noise-agent.patch'):
        patch = TOOL / name
        already_applied = subprocess.run(['git', '-C', SDK, 'apply', '--reverse', '--check', patch], capture_output=True)
        if already_applied.returncode != 0:
            subprocess.run(['git', '-C', SDK, 'apply', patch], check=True)
    for folder in (SDK, TOOL):
        subprocess.run([bun, 'install', '--frozen-lockfile'], cwd=folder, check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--browser', action='append', choices=BROWSERS, help='Repeat to select multiple browsers. Defaults to Edge and Chrome.')
    args = parser.parse_args()
    if sys.platform != 'darwin':
        parser.error('The current host supports macOS.')
    bun = shutil.which('bun') or str(Path.home() / '.bun/bin/bun')
    if not os.access(bun, os.X_OK):
        parser.error('Install Bun and make it available in PATH.')
    install_sdk(bun)
    manifest = json.loads((ROOT / 'muse-gadget-extension/manifest.json').read_text())
    digest = hashlib.sha256(base64.b64decode(manifest['key'])).hexdigest()[:32]
    extension_id = digest.translate(str.maketrans('0123456789abcdef', 'abcdefghijklmnop'))
    origin = f'chrome-extension://{extension_id}/'
    proxy = {name: os.environ[name] for key in PROXY_KEYS for name in (key, key.upper()) if name in os.environ}
    write_private(APP / 'gadget-extension.json', json.dumps({'bun': bun, 'origin': origin, 'proxy': proxy}) + '\n')
    executable = APP / 'muse-gadget-native'
    command = shlex.join([sys.executable, str(ROOT / 'muse-gadget-extension/native_host.py')])
    write_private(executable, '#!/bin/sh\nexec ' + command + ' "$@"\n', 0o700)
    native_manifest = json.dumps({
        'name': HOST, 'description': 'Muse Gadget local assistant', 'path': str(executable),
        'type': 'stdio', 'allowed_origins': [origin],
    }, indent=2) + '\n'
    for browser in args.browser or ('edge', 'chrome'):
        manifests = Path.home() / 'Library/Application Support' / BROWSERS[browser] / 'NativeMessagingHosts'
        write_private(manifests / (HOST + '.json'), native_manifest)
    print('Native host installed. Load this unpacked extension:')
    print(ROOT / 'muse-gadget-extension')


if __name__ == '__main__':
    main()
