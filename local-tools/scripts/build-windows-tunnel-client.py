#!/usr/bin/env python3
"""Build the pinned OpenAI Tunnel client with console-free Windows children."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import urllib.request
import zipfile


UPSTREAM_REVISION = "4b5267f823be0b046bb883aacb51603cfde3a0ea"
BUILD_VERSION = "0.0.13-no-console.1"
ROOT = Path(__file__).resolve().parents[1]


def run(*args: str, cwd: Path, env: dict[str, str]) -> None:
    subprocess.run(args, cwd=cwd, env=env, check=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--arch", choices=("amd64", "arm64"), default="amd64")
    parser.add_argument("--with-tests", action="store_true")
    args = parser.parse_args()
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    agents_temp = Path(tempfile.gettempdir()) / ".agents" if os.name == "nt" else Path("/tmp/.agents")
    agents_temp.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="codex-plus-tunnel-build-", dir=agents_temp) as temporary:
        scratch = Path(temporary)
        archive = scratch / "upstream.tar.gz"
        url = f"https://codeload.github.com/openai/tunnel-client/tar.gz/{UPSTREAM_REVISION}"
        print(f"Downloading pinned OpenAI tunnel-client {UPSTREAM_REVISION}", flush=True)
        with urllib.request.urlopen(url, timeout=120) as response, archive.open("wb") as target:
            shutil.copyfileobj(response, target)
        with tarfile.open(archive) as source_archive:
            source_archive.extractall(scratch / "source", filter="data")
        source = next((scratch / "source").iterdir())
        patch = ROOT / "patches" / "tunnel-client-windows-no-console.patch"
        env = {**os.environ, "GOOS": "windows", "GOARCH": args.arch, "CGO_ENABLED": "0", "GOTOOLCHAIN": "local"}
        env.update(GOCACHE=str(scratch / "go-cache"), GOMODCACHE=str(scratch / "go-modules"))
        run("git", "apply", "--check", str(patch), cwd=source, env=env)
        run("git", "apply", str(patch), cwd=source, env=env)
        run("go", "build", "-trimpath", "-o", str(output / "tunnel-client.exe"), "./cmd/client", cwd=source, env=env)
        if args.with_tests:
            for package, filename in (("session", "session-no-console.test.exe"), ("mcpclient", "mcp-no-console.test.exe")):
                module = "./pkg/codexplugin/session" if package == "session" else "./pkg/mcpclient"
                run("go", "test", "-c", "-trimpath", "-o", str(output / filename), module, cwd=source, env=env)
        manifest = {
            "version": BUILD_VERSION,
            "upstreamRepository": "openai/tunnel-client",
            "upstreamRevision": UPSTREAM_REVISION,
            "windowsNoConsole": True,
            "architecture": args.arch,
        }
        (output / "windows-no-console.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
        shutil.copyfile(source / "LICENSE", output / "LICENSE")
        zip_path = output / f"tunnel-client-v{BUILD_VERSION}-windows-{args.arch}.zip"
        with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as release:
            for filename in ("tunnel-client.exe", "windows-no-console.json", "LICENSE"):
                release.write(output / filename, filename)
        print(f"Built {zip_path}", flush=True)


if __name__ == "__main__":
    main()
