#!/usr/bin/env python3
"""config/models.yaml, llama-swap's model list: read it (no YAML library) and add models to it.

Used by the monitor (server.py: Add model) and, on its own, by the `models-autoadd` user service
(module.nix), which runs `models_yaml.py --scan` whenever a file appears in models/ or
image-models/checkpoints/:

  - every text .gguf in models/ (not an mmproj, only the first part of a split model) and every
    SDXL checkpoint in image-models/checkpoints/ that no entry uses gets a default entry at the
    end of models.yaml, marked `# Added automatically`. Tune it there afterwards.
  - entries are never removed, even when their file is gone (the monitor marks those).
  - a file named in an `# ignore: <file name>` line of models.yaml is never added: that's how an
    unwanted entry stays deleted.
  - a file still being written (its size or mtime changed in the last few seconds) is waited for.
  - each new models.yaml is checked with `llama-swap -validate` before it replaces the old one.

Standard library only.
"""

import argparse
import fcntl
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

INFERENCE = Path(__file__).resolve().parent.parent   # hearth-inference
LLM_DIR = INFERENCE / "models"
CHECKPOINT_DIR = INFERENCE / "image-models/checkpoints"
MODELS_YAML = INFERENCE / "config/models.yaml"
LOCK = INFERENCE / "config/.models.yaml.lock"        # a dotfile: llama-swap only reads *.yaml

REGISTER_KINDS = {"llm", "checkpoint"}
SAFE_NAME = re.compile(r"^[\w.+-]+$")
SHARD = re.compile(r"-(\d{5})-of-(\d{5})\.gguf$", re.I)
IGNORE = re.compile(r"^\s*#\s*ignore:\s*(\S+)", re.M)
STABLE_SECONDS = 10       # a file untouched this long is complete
MAX_WAIT = 3 * 3600       # gives up on a file still growing after this


# ---------------------------------------------------------------------------
# Reading
# ---------------------------------------------------------------------------

def _yaml_scalar(val):
    val = re.sub(r"\s+#.*$", "", val.strip())  # an inline comment
    if len(val) >= 2 and val[0] == val[-1] and val[0] in "'\"":
        val = val[1:-1]
    return val


def read_yaml(path):
    """The two levels of llama-swap's config the monitor needs, without a YAML library:
    {top key: scalar or {key: {field: scalar}}}. Fields are one line each (`cmd: ...`); a folded
    or multi-line scalar is joined with spaces."""
    out, top, current, field = {}, None, None, None
    try:
        lines = Path(path).read_text().splitlines()
    except OSError:
        return {}
    for line in lines:
        if not line.strip() or line.lstrip().startswith("#") or line.startswith(("%", "---")):
            continue
        indent = len(line) - len(line.lstrip(" "))
        if indent == 0:
            m = re.match(r"^([^\s:#][^:]*):\s*(.*)$", line)
            top, current, field = (m[1].strip("'\""), None, None) if m else (None, None, None)
            if m:
                out[top] = _yaml_scalar(m[2]) if m[2].strip() else {}
            continue
        if top is None or not isinstance(out.get(top), dict):
            continue
        if indent == 2 and (m := re.match(r"^  ([^\s:#][^:]*):\s*(.*)$", line)):
            key, val = m[1].strip("'\""), _yaml_scalar(m[2])
            if top == "macros":
                out[top][key] = "" if val in (">", ">-", "|", "|-") else val
                current, field = key, None
            else:
                out[top][key], current, field = {}, key, None
        elif current and indent == 4 and top != "macros" and (m := re.match(r"^    (\w+):\s*(.*)$", line)):
            field = m[1]
            val = _yaml_scalar(m[2])
            out[top][current][field] = "" if val in (">", ">-", "|", "|-") else val
        elif current and indent > (2 if top == "macros" else 4):  # the rest of a long scalar
            if top == "macros":
                out[top][current] = (out[top][current] + " " + line.strip()).strip()
            elif field:
                out[top][current][field] = (out[top][current][field] + " " + line.strip()).strip()
    return out


def ignored(text):
    """File names from `# ignore: <file>` lines: never added automatically."""
    return set(IGNORE.findall(text))


# ---------------------------------------------------------------------------
# Adding
# ---------------------------------------------------------------------------

def model_id(filename):
    stem = re.sub(r"(-\d{5}-of-\d{5})?\.(gguf|safetensors)$", "", filename, flags=re.I)
    return re.sub(r"[^a-z0-9.]+", "-", stem.lower()).strip("-.") or "model"


@contextmanager
def locked():
    """One writer at a time (the monitor and the autoadd service)."""
    with open(LOCK, "w") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(f, fcntl.LOCK_UN)


def _folder(kind):
    return "${models}" if kind == "llm" else "${images}/checkpoints"


def register_model(filename, kind, swap_config=None, note="Added by models-monitor"):
    """Adds the file to config/models.yaml. Returns the new model's id, or raises ValueError.
    swap_config: llama-swap's base config (settings and macros), to validate the new list."""
    if kind not in REGISTER_KINDS:
        raise ValueError("only text models and SDXL checkpoints can be added on their own")
    if "mmproj" in filename.lower():
        raise ValueError("an mmproj (a model's eyes) goes in its model's cmd, as --mmproj")
    if not SAFE_NAME.match(filename):
        raise ValueError("the file name has characters models.yaml would need quoted: add it by hand")
    with locked():
        try:
            text = MODELS_YAML.read_text()
        except OSError as e:
            raise ValueError(f"can't read {MODELS_YAML}: {e}") from None
        tops = [l for l in text.splitlines() if re.match(r"^[^\s#]", l)]
        if not tops or not tops[-1].startswith("models:"):
            raise ValueError("models.yaml doesn't end with its models: list, add it by hand")
        folder = _folder(kind)
        if f"{folder}/{filename}" in text:
            raise ValueError("already in models.yaml")
        existing = set(read_yaml(MODELS_YAML).get("models") or {})
        base_id = mid = model_id(filename)
        n = 2
        while mid in existing:
            mid, n = f"{base_id}-{n}", n + 1
        stem = re.sub(r"(-\d{5}-of-\d{5})?\.(gguf|safetensors)$", "", filename, flags=re.I)
        if kind == "llm":
            entry = (f"  {mid}:\n    name: {json.dumps(stem)}\n    cmd: ${{llm}} -m {folder}/{filename}\n"
                     f"    metadata: {{kind: text}}\n")
        else:
            entry = (f"  {mid}:\n    name: {json.dumps(stem)}\n    cmd: ${{sd}} -m {folder}/{filename}\n"
                     f"    checkEndpoint: /sdapi/v1/sd-models\n    metadata: {{kind: image}}\n")
        new = text.rstrip("\n") + f"\n\n  # {note}\n" + entry
        # Checked in a folder of its own (not config/: llama-swap watches it), then swapped in at once
        with tempfile.TemporaryDirectory(prefix="models-yaml-") as tmp_dir:
            (Path(tmp_dir) / "models.yaml").write_text(new)
            exe = shutil.which("llama-swap")
            if swap_config and exe:
                res = subprocess.run([exe, "-validate", "-config", swap_config, "-config-dir", tmp_dir],
                                     capture_output=True, text=True, timeout=20)
                if res.returncode:
                    raise ValueError("llama-swap refused it: " + (res.stderr or res.stdout).strip()[:300])
        tmp = MODELS_YAML.parent / ".models.yaml.part"
        tmp.write_text(new)
        os.replace(tmp, MODELS_YAML)
        return mid


# ---------------------------------------------------------------------------
# Scanning (the autoadd service)
# ---------------------------------------------------------------------------

def candidates():
    """(file name, kind, every file it needs) for each file that could have an entry of its own."""
    out = []
    if LLM_DIR.is_dir():
        for p in sorted(LLM_DIR.glob("*.gguf")):
            name = p.name
            if "mmproj" in name.lower():
                continue
            if m := SHARD.search(name):
                if m[1] != "00001":
                    continue
                total = int(m[2])
                parts = [p.with_name(SHARD.sub(f"-{i:05d}-of-{m[2]}.gguf", name)) for i in range(1, total + 1)]
            else:
                parts = [p]
            out.append((name, "llm", parts))
    if CHECKPOINT_DIR.is_dir():
        out += [(p.name, "checkpoint", [p]) for p in sorted(CHECKPOINT_DIR.glob("*.safetensors"))]
    return out


def missing(text):
    """The candidates no entry uses and no `# ignore:` line names."""
    skip = ignored(text)
    return [(name, kind, parts) for name, kind, parts in candidates()
            if name not in skip and f"{_folder(kind)}/{name}" not in text]


def _state(parts):
    try:
        return tuple((s.st_size, s.st_mtime) for s in (p.stat() for p in parts))
    except OSError:
        return None  # a part isn't there (yet)


def wait_complete(parts):
    """True once every part exists and hasn't changed for STABLE_SECONDS."""
    start = time.time()
    while time.time() - start < MAX_WAIT:
        st = _state(parts)
        if st and time.time() - max(m for _, m in st) >= STABLE_SECONDS:
            time.sleep(1)
            if _state(parts) == st:
                return True
        elif st is None and time.time() - start > 60:
            return False  # a split model with a part missing: wait for the next change instead
        time.sleep(2)
    return False


def scan(swap_config=None, dry_run=False):
    """Adds what's missing; loops until a pass finds nothing new (files can arrive meanwhile)."""
    failed = set()
    while True:
        try:
            text = MODELS_YAML.read_text()
        except OSError as e:
            print(f"can't read {MODELS_YAML}: {e}", file=sys.stderr)
            return 1
        todo = [c for c in missing(text) if c[0] not in failed]
        if not todo:
            return 1 if failed else 0
        for name, kind, parts in todo:
            if dry_run:
                print(f"would add {name} ({kind})")
                failed.add(name)
                continue
            if not wait_complete(parts):
                print(f"{name}: not complete, skipped", file=sys.stderr)
                failed.add(name)
                continue
            try:
                mid = register_model(name, kind, swap_config, note="Added automatically")
                print(f"added {name} as {mid}")
            except (ValueError, OSError, subprocess.SubprocessError) as e:
                if str(e) != "already in models.yaml":
                    print(f"{name}: {e}", file=sys.stderr)
                    failed.add(name)
        if dry_run:
            return 0


def main():
    p = argparse.ArgumentParser(description="Adds the model files no entry uses to config/models.yaml.")
    p.add_argument("--scan", action="store_true", help="add every missing model (the default)")
    p.add_argument("--dry-run", action="store_true", help="only list what would be added")
    p.add_argument("--swap-config", help="llama-swap's base config, to validate the new list")
    args = p.parse_args()
    sys.exit(scan(args.swap_config, args.dry_run))


if __name__ == "__main__":
    main()
