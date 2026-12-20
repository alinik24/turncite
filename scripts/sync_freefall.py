"""Sync vendored Freefall helper modules from upstream walidboulanouar/freefall.

Usage:
    python -m scripts.sync_freefall --check
    python -m scripts.sync_freefall --apply
    python -m scripts.sync_freefall --apply --commit <40-char-sha>
"""
from __future__ import annotations

import argparse
import ast
import datetime
import hashlib
import json
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FREEFALL_DIR = ROOT / "meeting_stack" / "freefall"
MANIFEST_PATH = FREEFALL_DIR / "UPSTREAM.json"

PAYLOAD_HEADER = (
    '"""Freefall openai_compatible.build_payload, upstream and license in this package."""\n'
    "from typing import Sequence\n"
    "from .types import Frame, Message\n\n"
)


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def fetch_bytes(url: str, timeout: int = 30) -> bytes:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "TurnCite-Freefall-Sync/1.0",
            "Accept": "application/vnd.github+json",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


def resolve_upstream_commit(repo: str, branch: str, timeout: int = 30) -> str:
    url = f"https://api.github.com/repos/{repo}/commits/{branch}"
    payload = json.loads(fetch_bytes(url, timeout=timeout).decode("utf-8"))
    sha = str(payload.get("sha", "")).strip()
    if len(sha) != 40:
        raise RuntimeError(f"Unexpected commit SHA from {url}: {sha!r}")
    return sha


def extract_function_source(source: str, symbol: str) -> str:
    tree = ast.parse(source)
    lines = source.splitlines()
    for node in tree.body:
        if isinstance(node, ast.FunctionDef) and node.name == symbol:
            segment = "\n".join(lines[node.lineno - 1 : node.end_lineno])
            return PAYLOAD_HEADER + segment + "\n"
    raise ValueError(f"Function {symbol!r} not found in upstream source")


def render_file_content(entry: dict, raw_bytes: bytes) -> bytes:
    mode = entry.get("mode", "copy")
    if mode == "copy":
        return raw_bytes.replace(b"\r\n", b"\n")
    if mode == "extract_function":
        symbol = entry["symbol"]
        text = raw_bytes.decode("utf-8").replace("\r\n", "\n")
        return extract_function_source(text, symbol).encode("utf-8")
    raise ValueError(f"Unsupported sync mode: {mode!r}")


def verify_local_manifest(freefall_dir: Path = FREEFALL_DIR) -> list[str]:
    manifest = json.loads((freefall_dir / "UPSTREAM.json").read_text(encoding="utf-8"))
    errors: list[str] = []
    for name, entry in manifest.get("files", {}).items():
        target = freefall_dir / name
        if not target.exists():
            errors.append(f"Missing vendored file: {name}")
            continue
        actual_norm = sha256_bytes(target.read_bytes().replace(b"\r\n", b"\n"))
        actual_raw = sha256_bytes(target.read_bytes())
        expected = entry.get("sha256", "")
        if expected not in (actual_norm, actual_raw):
            errors.append(
                f"Checksum mismatch for {name}: expected {expected}, got {actual_norm}"
            )
    init_text = (freefall_dir / "__init__.py").read_text(encoding="utf-8")
    if manifest.get("commit", "") not in init_text:
        errors.append("Commit SHA in __init__.py does not match UPSTREAM.json")
    return errors


def sync_from_upstream(
    *,
    apply: bool = False,
    commit: str | None = None,
    freefall_dir: Path = FREEFALL_DIR,
    fetcher=fetch_bytes,
    commit_resolver=resolve_upstream_commit,
) -> dict:
    manifest_path = freefall_dir / "UPSTREAM.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    repo = manifest["repository"]
    branch = manifest.get("branch", "main")
    target_commit = commit or commit_resolver(repo, branch)
    changed_files: list[str] = []
    new_hashes: dict[str, str] = {}

    for name, entry in manifest["files"].items():
        upstream_path = entry["upstream_path"]
        raw_url = f"https://raw.githubusercontent.com/{repo}/{target_commit}/{upstream_path}"
        raw_bytes = fetcher(raw_url)
        rendered = render_file_content(entry, raw_bytes)
        new_hash = sha256_bytes(rendered)
        new_hashes[name] = new_hash
        target = freefall_dir / name
        current = target.read_bytes().replace(b"\r\n", b"\n") if target.exists() else b""
        if current != rendered:
            changed_files.append(name)
            if apply:
                target.write_bytes(rendered)

    commit_changed = target_commit != manifest.get("commit")
    if apply and (changed_files or commit_changed):
        manifest["commit"] = target_commit
        manifest["synced_at"] = datetime.date.today().isoformat()
        for name, h in new_hashes.items():
            manifest["files"][name]["sha256"] = h
        manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
        init_line = f'"""Freefall capture gate, upstream {target_commit}, {manifest.get("license", "MIT")}."""\n'
        (freefall_dir / "__init__.py").write_text(init_line, encoding="utf-8")

    return {
        "repository": repo,
        "previous_commit": manifest.get("commit") if not apply else None,
        "target_commit": target_commit,
        "commit_changed": commit_changed,
        "changed_files": changed_files,
        "applied": apply,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--verify-local", action="store_true", help="Verify vendored files against UPSTREAM.json offline")
    mode.add_argument("--check", action="store_true", help="Check upstream for updates without modifying files")
    mode.add_argument("--apply", action="store_true", help="Sync vendored files and UPSTREAM.json from upstream")
    parser.add_argument("--commit", default=None, help="Optional 40-character upstream commit SHA")
    args = parser.parse_args(argv)

    if args.verify_local:
        errors = verify_local_manifest()
        if errors:
            for err in errors:
                print(err, file=sys.stderr)
            return 1
        print("Local Freefall manifest verified.")
        return 0

    result = sync_from_upstream(apply=args.apply, commit=args.commit)
    print(json.dumps(result, indent=2))
    if args.check and (result["changed_files"] or result["commit_changed"]):
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
