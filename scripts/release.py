"""Build the three independent artifacts without installing or publishing anything."""
from __future__ import annotations

import ast
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / 'dist'
NODE = 'ComfyUI-DSH-Canvas'
BRIDGE = ROOT / 'comfyui-bridge' / NODE
SKILL = 'comfyui-canvas-control'
SKILLS = ROOT / 'skill' / SKILL
MANUAL = 'docs/INSTALL.zh.md'
VERSION = json.loads((ROOT / 'package.json').read_bytes())['version']
SKILL_FILES = ['SKILL.md', 'references/layout-recipes.md', 'references/tool-matrix.md',
               'references/workflow-file-quirks.md', 'scripts/pick-node.mjs']
HOST_FILES = ['package.json', 'cordis.patch.yml', 'LICENSE', 'NOTICE', 'README.md', 'README.zh.md',
              'SECURITY.md', 'CHANGELOG.md', 'bin/cli.mjs', 'bin/paths.mjs', 'lib/client.js',
              'lib/index.js', 'lib/skill-sync.js', 'lib/utils.js', 'lib/bridge-client.js', 'icon.svg',
              'locale/zh.json', 'locale/en.json', 'mcp/README.md', 'mcp/server.mjs', MANUAL,
              *[f'skill/{SKILL}/{f}' for f in SKILL_FILES]]
NODE_FILES = ['__init__.py', 'mcp_http.py', 'entry/bridge.js', 'tools.json', 'version.json']


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def normalized(path):
    require(path.resolve().is_relative_to(ROOT) and not path.is_symlink(), f'Unexpected link: {path}')
    return path.read_bytes().replace(b'\r\n', b'\n')


def write_zip(archive, prefix, files):
    expected = {prefix + '/' + k: normalized(v) for k, v in files.items()}
    with zipfile.ZipFile(archive, 'w') as z:
        for name, content in sorted(expected.items()):
            zi = zipfile.ZipInfo(name, (1980, 1, 1, 0, 0, 0))
            zi.create_system = 3
            zi.external_attr = (0o100755 if name.endswith('.mjs') else 0o100644) << 16
            z.writestr(zi, content, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
    with zipfile.ZipFile(archive) as z:
        require(sorted(z.namelist()) == sorted(expected), 'ZIP member mismatch')
        for name, content in expected.items():
            require(z.read(name) == content, 'Unexpected ZIP contents: ' + name)


def main():
    require(re.fullmatch(r'\d+\.\d+\.\d+', VERSION), 'Expected a stable version')
    for source in ('__init__.py', 'mcp_http.py'):
        ast.parse(normalized(BRIDGE / source))
    for source in ('tools.json', 'version.json'):
        require(json.loads((BRIDGE / source).read_bytes())['version'] == VERSION, source + ' version drift')
    for source, label in [(BRIDGE / '__init__.py', '__version__'), (SKILLS / 'SKILL.md', 'version'),
                          (ROOT / 'lib/client.js', 'var PLUGIN_VERSION_2')]:
        require(re.search(rf'(?m)^{label}\s*[:=]\s*[\'"]?{re.escape(VERSION)}[\'"]?;?$',
                          normalized(source).decode()), 'Version drift: ' + str(source))
    for cmd in (['node', 'scripts/http-tools.mjs', '--check'], ['node', 'scripts/check-pack.mjs']):
        subprocess.run(cmd, cwd=ROOT, check=True)
    DIST.mkdir(exist_ok=True)
    require(DIST.resolve() == ROOT / 'dist', 'dist cannot be a link')
    with tempfile.TemporaryDirectory(dir=DIST) as tmp:
        out = Path(tmp)
        stage = out / 'host'
        # npm includes nested README/CHANGELOG files even with some files filters.
        # Use a clean allowlisted stage so notes, captures and local settings cannot leak.
        for rel in HOST_FILES:
            path = stage / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(normalized(ROOT / rel))
            if rel in ('bin/cli.mjs', 'mcp/server.mjs'):
                path.chmod(0o755)
        npm = shutil.which('npm.cmd' if os.name == 'nt' else 'npm')
        require(npm, 'npm not found')
        subprocess.run([npm, 'pack', '--silent', '--ignore-scripts', '--pack-destination', '..'], cwd=stage, check=True)
        host = out / f'dsh-comfyui-canvas-control-{VERSION}.tgz'
        with tarfile.open(host, 'r:gz') as tar:
            require(sorted(tar.getnames()) == sorted('package/' + f for f in HOST_FILES), 'Unexpected TGZ manifest')
            for member in tar:
                require(member.isfile() and tar.extractfile(member).read() == (stage / member.name[8:]).read_bytes(),
                        f'File mismatch: {member.name}')
            tar.extractall(out / 'check', filter='data')
        pkg = out / 'check' / 'package'
        subprocess.run(['node', 'test/verify-host.mjs', str(pkg)], cwd=ROOT, check=True)
        require(subprocess.check_output(['node', str(pkg / 'mcp/server.mjs'), '--version'], cwd=out).decode().strip() == VERSION,
                'stdio version drift')
        node = out / f'{NODE}-{VERSION}.zip'
        skill = out / f'{SKILL}-skill-{VERSION}.zip'
        legal = {'LICENSE': ROOT / 'LICENSE', 'NOTICE': ROOT / 'NOTICE'}
        write_zip(node, NODE, {**{f: BRIDGE / f for f in NODE_FILES}, **legal, 'INSTALL.zh.md': ROOT / MANUAL})
        write_zip(skill, SKILL, {f: SKILLS / f for f in SKILL_FILES})
        with zipfile.ZipFile(skill) as z:
            for rel in SKILL_FILES:
                require(z.read(f'{SKILL}/{rel}') == (pkg / 'skill' / SKILL / rel).read_bytes(), 'Skill mismatch: ' + rel)
        guide = out / 'INSTALL.zh.md'
        guide.write_bytes(normalized(ROOT / MANUAL))
        text = guide.read_text(encoding='utf8')
        require(text.count('\n|') >= 10 and all(x.name in text for x in (host, node, skill)), 'Incomplete manual')
        files = [host, node, skill, guide]
        checksums = out / 'SHA256SUMS.txt'
        checksums.write_text(''.join(f'{hashlib.sha256(f.read_bytes()).hexdigest()}  {f.name}\n' for f in files), encoding='ascii', newline='\n')
        for f in [*files, checksums]:
            print(f'OK  {f.name}  {f.stat().st_size} bytes')
            f.replace(DIST / f.name)


if __name__ == '__main__':
    main()
