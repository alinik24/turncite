"""Tests for Freefall upstream manifest and deterministic sync script."""
from __future__ import annotations

import json
from pathlib import Path

from scripts.sync_freefall import (
    FREEFALL_DIR,
    extract_function_source,
    sync_from_upstream,
    verify_local_manifest,
)


def test_local_freefall_manifest_is_consistent():
    assert verify_local_manifest(FREEFALL_DIR) == []


def test_extract_function_source_extracts_build_payload():
    sample = (
        "def helper():\n"
        "    return 1\n\n"
        "def build_payload(model, messages, images, max_tokens):\n"
        "    return {'model': model}\n\n"
        "class Other:\n"
        "    pass\n"
    )
    out = extract_function_source(sample, "build_payload")
    assert "from .types import Frame, Message" in out
    assert "def build_payload(model, messages, images, max_tokens):" in out
    assert "class Other" not in out


def test_sync_from_upstream_updates_files_and_manifest(tmp_path: Path):
    pkg = tmp_path / "freefall"
    pkg.mkdir()
    (pkg / "__init__.py").write_text('"""Freefall capture gate, upstream oldsha, MIT."""\n', encoding="utf-8")
    (pkg / "gate.py").write_text("OLD = 1\n", encoding="utf-8")
    (pkg / "payload.py").write_text("OLD = 1\n", encoding="utf-8")
    manifest = {
        "repository": "walidboulanouar/freefall",
        "branch": "main",
        "license": "MIT",
        "commit": "0" * 40,
        "files": {
            "gate.py": {"upstream_path": "src/freefall/capture/gate.py", "mode": "copy", "sha256": ""},
            "payload.py": {
                "upstream_path": "src/freefall/providers/openai_compatible.py",
                "mode": "extract_function",
                "symbol": "build_payload",
                "sha256": "",
            },
        },
    }
    (pkg / "UPSTREAM.json").write_text(json.dumps(manifest), encoding="utf-8")

    new_sha = "a" * 40
    fixtures = {
        f"https://raw.githubusercontent.com/walidboulanouar/freefall/{new_sha}/src/freefall/capture/gate.py": b"NEW = 2\n",
        f"https://raw.githubusercontent.com/walidboulanouar/freefall/{new_sha}/src/freefall/providers/openai_compatible.py": (
            b"def build_payload(model, messages, images, max_tokens):\n    return {'model': model}\n"
        ),
    }

    res = sync_from_upstream(
        apply=True,
        freefall_dir=pkg,
        fetcher=lambda url: fixtures[url],
        commit_resolver=lambda repo, branch: new_sha,
    )
    assert res["commit_changed"] is True
    assert set(res["changed_files"]) == {"gate.py", "payload.py"}
    assert verify_local_manifest(pkg) == []
    assert (pkg / "gate.py").read_text(encoding="utf-8") == "NEW = 2\n"
    assert "def build_payload" in (pkg / "payload.py").read_text(encoding="utf-8")
