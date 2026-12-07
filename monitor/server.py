#!/usr/bin/env python3
"""Models monitor: what holds my GPU, what waits for it, and every model file I have.

Run:  python3 server.py [--port 8480] [--swap http://127.0.0.1:8094]
Then open http://localhost:8480

The models run in llama-swap (hearth-inference, the repo this folder is in): one model in the VRAM
at a time, loaded on demand. This page shows
  - the GPU (amdgpu sysfs) and what each process holds in its VRAM (DRM fdinfo)
  - llama-swap's models, their state, and the requests in flight or waiting (its event stream)
  - the last requests (tokens/s, durations) and each model's log
  - every model file on disk: .gguf anywhere under ~/dev/ai, and the image models
    (.safetensors / .gguf) in the image folder, read from their headers
  - llama-servers / sd-servers running outside llama-swap and their units
What it changes: load / unload a model, cancel a request, download a model file and add it to
llama-swap's list (config/models.yaml).

Only listens on 127.0.0.1 and checks the Host header. Standard library only.
"""

import argparse
import json
import os
import re
import shlex
import shutil
import struct
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from http.cookies import CookieError, SimpleCookie
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

from history import DEFAULT_DB, History
from models_yaml import MODELS_YAML, REGISTER_KINDS, read_yaml, register_model

HERE = Path(__file__).resolve().parent
HOME = Path.home()
UID = os.getuid()
PAGE = os.sysconf("SC_PAGE_SIZE")
TICKS = os.sysconf("SC_CLK_TCK")

INFERENCE = HERE.parent                              # hearth-inference, this folder's repo
LLM_ROOTS = [HOME / "dev/ai"]                        # .gguf files, anywhere below
IMAGE_ROOT = INFERENCE / "image-models"              # image models, one folder per kind
LLM_DOWNLOADS = INFERENCE / "models"
# Image folders: folder name -> kind shown on the page (and where a download of that kind goes)
IMAGE_KINDS = {"checkpoints": "checkpoint", "diffusion_models": "diffusion", "unet": "diffusion",
               "text_encoders": "encoder", "clip": "encoder", "vae": "vae", "loras": "lora",
               "upscale_models": "upscaler"}
KIND_FOLDER = {"checkpoint": "checkpoints", "diffusion": "diffusion_models", "encoder": "text_encoders",
               "vae": "vae", "lora": "loras", "upscaler": "upscale_models"}
IMAGE_EXT = {".safetensors", ".gguf", ".ckpt", ".pt", ".pth"}

# Folders never walked into while looking for model files.
SKIP_NAMES = {"node_modules", "__pycache__", ".venv", "venv", "site-packages", ".git", "target", "output", "input"}

# Where llama-server units can be (the nix ones, mine, and transient ones in /run/user).
UNIT_DIRS = [
    HOME / ".config/systemd/user",
    Path(f"/run/user/{UID}/systemd/user"),
    Path(f"/run/user/{UID}/systemd/transient"),
    Path("/etc/systemd/user"),
]
SERVERS = {"llama-server", "sd-server"}


def read(path, default=None):
    try:
        return Path(path).read_text().strip()
    except OSError:
        return default


def num(path):
    try:
        return int(read(path))
    except (TypeError, ValueError):
        return None


def https_only(url):
    """A link from file metadata, only if it's https:// (no javascript: in an href)."""
    return url if isinstance(url, str) and url.lower().startswith("https://") else None


# ---------------------------------------------------------------------------
# GGUF header
# ---------------------------------------------------------------------------

# llama_ftype (general.file_type)
FILE_TYPES = {
    0: "F32", 1: "F16", 2: "Q4_0", 3: "Q4_1", 7: "Q8_0", 8: "Q5_0", 9: "Q5_1",
    10: "Q2_K", 11: "Q3_K_S", 12: "Q3_K_M", 13: "Q3_K_L", 14: "Q4_K_S", 15: "Q4_K_M",
    16: "Q5_K_S", 17: "Q5_K_M", 18: "Q6_K", 19: "IQ2_XXS", 20: "IQ2_XS", 21: "Q2_K_S",
    22: "IQ3_XS", 23: "IQ3_XXS", 24: "IQ1_S", 25: "IQ4_NL", 26: "IQ3_S", 27: "IQ3_M",
    28: "IQ2_S", 29: "IQ2_M", 30: "IQ4_XS", 31: "IQ1_M", 32: "BF16", 36: "TQ1_0",
    37: "TQ2_0", 38: "MXFP4_MOE",
}
# ggml_type (tensor types)
TENSOR_TYPES = {
    0: "F32", 1: "F16", 2: "Q4_0", 3: "Q4_1", 6: "Q5_0", 7: "Q5_1", 8: "Q8_0", 9: "Q8_1",
    10: "Q2_K", 11: "Q3_K", 12: "Q4_K", 13: "Q5_K", 14: "Q6_K", 15: "Q8_K", 16: "IQ2_XXS",
    17: "IQ2_XS", 18: "IQ3_XXS", 19: "IQ1_S", 20: "IQ4_NL", 21: "IQ3_S", 22: "IQ2_S",
    23: "IQ4_XS", 24: "I8", 25: "I16", 26: "I32", 27: "I64", 28: "F64", 29: "IQ1_M",
    30: "BF16", 34: "TQ1_0", 35: "TQ2_0", 39: "MXFP4",
}
SCALAR = {0: "<B", 1: "<b", 2: "<H", 3: "<h", 4: "<I", 5: "<i", 6: "<f", 7: "<?", 10: "<Q", 11: "<q", 12: "<d"}


class Reader:
    def __init__(self, f):
        self.f = f

    def take(self, fmt):
        size = struct.calcsize(fmt)
        data = self.f.read(size)
        if len(data) < size:
            raise ValueError("truncated header")
        return struct.unpack(fmt, data)[0]

    def string(self, keep=True):
        n = self.take("<Q")
        if n > 1 << 24:
            raise ValueError("bad string length")
        if not keep:
            self.f.seek(n, 1)
            return None
        return self.f.read(n).decode("utf-8", "replace")

    def value(self, vtype, key):
        if vtype in SCALAR:
            return self.take(SCALAR[vtype])
        if vtype == 8:
            # Chat templates are long but useful: keep them. Other huge strings are cut.
            s = self.string()
            return s if key.endswith("chat_template") or len(s) < 4096 else s[:4096] + "…"
        if vtype == 9:
            etype, count = self.take("<I"), self.take("<Q")
            # Arrays (token lists, merges…): only their length, except small numeric ones
            if etype in SCALAR:
                size = struct.calcsize(SCALAR[etype])
                if count <= 256:
                    return {"array": [self.take(SCALAR[etype]) for _ in range(count)]}
                self.f.seek(size * count, 1)
            elif etype == 8:
                for _ in range(count):
                    self.string(keep=False)
            else:
                for _ in range(count):
                    self.value(etype, key)
            return {"array_len": count}
        raise ValueError(f"unknown GGUF value type {vtype}")


def read_gguf(path):
    """GGUF metadata + a summary of the tensors (count, parameters, types, a few names)."""
    with open(path, "rb", buffering=1 << 20) as f:
        r = Reader(f)
        if f.read(4) != b"GGUF":
            raise ValueError("not a GGUF file")
        version = r.take("<I")
        n_tensors, n_kv = r.take("<Q"), r.take("<Q")
        meta = {}
        for _ in range(n_kv):
            key = r.string()
            meta[key] = r.value(r.take("<I"), key)
        params, types, names = 0, {}, []
        for _ in range(n_tensors):
            name = r.string(keep=len(names) < 400)
            if name:
                names.append(name)
            dims = [r.take("<Q") for _ in range(r.take("<I"))]
            ttype = TENSOR_TYPES.get(r.take("<I"), "?")
            r.take("<Q")
            n = 1
            for d in dims:
                n *= d
            params += n
            types[ttype] = types.get(ttype, 0) + n
    return {"version": version, "tensors": n_tensors, "params": params, "tensor_types": types, "meta": meta,
            "names": names}


def number(v):
    """v if it's a number, a list of numbers or {"array_len": n}, else None. The header says
    each value's type, so a file could put text (even HTML) where a number belongs."""
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return v
    if isinstance(v, list) and all(isinstance(x, (int, float)) and not isinstance(x, bool) for x in v):
        return v
    if isinstance(v, dict):
        if isinstance(v.get("array_len"), int):
            return {"array_len": v["array_len"]}
        if "array" in v and number(v["array"]) is not None:
            return {"array": v["array"]}
    return None


def text(v):
    return v if isinstance(v, str) else None


def model_name(name, path):
    """general.name, unless it has nothing to do with the file (some exports say "Raw_Model")."""
    words = [w for w in re.split(r"[^a-z0-9.]+", (name or "").lower()) if len(w) >= 3]
    if not words or not any(w in path.name.lower() for w in words):
        return path.stem
    return name


def family_from_names(names):
    """The image model family, guessed from tensor names (safetensors or GGUF)."""
    joined = "\n".join(names[:400])
    if "lora_te2_" in joined or "conditioner.embedders.1" in joined:
        return "SDXL"
    if "cap_embedder" in joined or "context_refiner" in joined or "noise_refiner" in joined:
        return "Z-Image"
    if "distilled_guidance_layer" in joined:
        return "Chroma"
    if "double_blocks" in joined or "single_blocks" in joined:
        return "FLUX"
    if "input_blocks" in joined or "lora_unet_down_blocks" in joined:
        return "Stable Diffusion"
    return None


def quant_in_name(name):
    """The quant written in a file name (newer types than FILE_TYPES knows: Q2_0, TQ…)."""
    m = re.search(r"(?<![A-Za-z0-9])(I?Q\d+_[0-9A-Z_]*[0-9A-Z]|TQ\d_\d|BF16|F16|F32)(?![A-Za-z0-9])", name, re.I)
    return m[1].upper() if m else None


def summarize_gguf(path, info, kind):
    m = info["meta"]
    arch = text(m.get("general.architecture")) or "?"
    a = lambda k: number(m.get(f"{arch}.{k}"))  # noqa: E731
    ftype = number(m.get("general.file_type"))
    template = text(m.get("tokenizer.chat_template")) or ""
    if kind == "llm":
        if arch == "clip" or m.get("general.type") == "mmproj" or "mmproj" in path.name.lower():
            kind = "mmproj"
        elif "tokenizer.ggml.model" not in m:
            kind = "other"  # diffusion models, encoders without a tokenizer outside the image folder
    flat = lambda v: v["array"] if isinstance(v, dict) and "array" in v else v  # noqa: E731
    tokens = number(m.get("tokenizer.ggml.tokens"))
    return {
        "kind": kind,
        "format": "GGUF",
        "name": model_name(text(m.get("general.name")), path),
        "arch": arch,
        "family": family_from_names(info["names"]) if kind in ("diffusion", "checkpoint", "lora") else None,
        "size_label": text(m.get("general.size_label")),
        "quant": FILE_TYPES.get(ftype) or quant_in_name(path.name) or (f"type {ftype}" if ftype is not None else None),
        "params": info["params"],
        "tensors": info["tensors"],
        "tensor_types": dict(sorted(info["tensor_types"].items(), key=lambda kv: -kv[1])),
        "context_length": a("context_length"),
        "layers": a("block_count"),
        "embedding": a("embedding_length"),
        "heads": flat(a("attention.head_count")),
        "kv_heads": flat(a("attention.head_count_kv")),
        "experts": a("expert_count"),
        "experts_used": a("expert_used_count"),
        "vocab": tokens.get("array_len") if isinstance(tokens, dict) else None,
        "chat_template": template,
        "tools": "tool" in template,
        "thinking": "think" in template,
        "license": text(m.get("general.license")),
        "author": text(m.get("general.author") or m.get("general.organization")),
        "base_model": text(m.get("general.base_model.0.name")),
        "repo": https_only(m.get("general.repo_url") or m.get("general.source.url")),
        "meta": {k: v for k, v in m.items() if k != "tokenizer.chat_template"},
    }


# ---------------------------------------------------------------------------
# safetensors header
# ---------------------------------------------------------------------------

# LoRA training metadata worth showing (kohya ss_*, modelspec.*); the rest stays in "all metadata"
LORA_KEYS = {"ss_base_model_version": "Trained on", "modelspec.architecture": "Architecture",
             "ss_network_dim": "Rank", "ss_network_alpha": "Alpha", "ss_output_name": "Output name",
             "modelspec.title": "Title", "modelspec.author": "Author", "ss_sd_model_name": "Base model file",
             "ss_num_train_images": "Training images", "ss_epoch": "Epochs", "ss_training_comment": "Comment",
             "modelspec.trigger_phrase": "Trigger words"}


def read_safetensors(path):
    with open(path, "rb") as f:
        head = f.read(8)
        if len(head) < 8:
            raise ValueError("truncated file")
        n = struct.unpack("<Q", head)[0]
        if not 2 <= n <= 200 << 20:
            raise ValueError("not a safetensors file")
        header = json.loads(f.read(n))
    meta = header.pop("__metadata__", None) or {}
    params, types = 0, {}
    for t in header.values():
        if not isinstance(t, dict):
            continue
        count = 1
        for d in t.get("shape") or []:
            count *= d
        params += count
        types[t.get("dtype", "?")] = types.get(t.get("dtype", "?"), 0) + count
    return {"tensors": len(header), "params": params, "tensor_types": types, "names": sorted(header)[:400],
            "meta": {str(k): v if isinstance(v, str) else json.dumps(v) for k, v in meta.items()}}


def summarize_safetensors(path, info, kind):
    meta = info["meta"]
    main = max(info["tensor_types"].items(), key=lambda kv: kv[1])[0] if info["tensor_types"] else None
    details = {label: meta[k][:300] for k, label in LORA_KEYS.items() if meta.get(k)}
    base = meta.get("ss_base_model_version") or meta.get("modelspec.architecture") or ""
    family = ("SDXL" if re.search(r"sdxl|stable-diffusion-xl", base, re.I) else
              "FLUX" if re.search(r"flux", base, re.I) else None) or family_from_names(info["names"])
    return {
        "kind": kind,
        "format": "safetensors",
        "name": meta.get("modelspec.title") or meta.get("ss_output_name") or path.stem,
        "family": family,
        "quant": main,
        "params": info["params"],
        "tensors": info["tensors"],
        "tensor_types": dict(sorted(info["tensor_types"].items(), key=lambda kv: -kv[1])),
        "details": details,
        # Training tag counts can be megabytes: cut every value
        "meta": {k: (v if len(v) < 600 else v[:600] + "…") for k, v in meta.items()},
    }


# ---------------------------------------------------------------------------
# Model files
# ---------------------------------------------------------------------------

def image_kind(path):
    try:
        rel = path.relative_to(IMAGE_ROOT)
    except ValueError:
        return None
    return IMAGE_KINDS.get(rel.parts[0]) if len(rel.parts) > 1 else None


class Files:
    """Every model file, parsed once per (size, mtime)."""

    def __init__(self):
        self.cache = {}
        self.lock = threading.Lock()
        self.result = None

    def _walk(self, root, match):
        for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
            dirnames[:] = [d for d in dirnames if d not in SKIP_NAMES and not d.startswith(".")]
            for name in filenames:
                if match(name):
                    yield Path(dirpath) / name

    def scan(self):
        with self.lock:
            found = {}  # real path -> every path it's seen at (symlinks)
            paths = [p for r in LLM_ROOTS for p in self._walk(r, lambda n: n.lower().endswith(".gguf"))]
            if IMAGE_ROOT.is_dir():
                paths += self._walk(IMAGE_ROOT, lambda n: Path(n).suffix.lower() in IMAGE_EXT)
            for p in paths:
                try:
                    real = p.resolve(strict=True)
                    if real.stat().st_size:
                        found.setdefault(real, set()).add(str(p))
                except OSError:
                    continue
            files = []
            for real, seen in sorted(found.items()):
                st = real.stat()
                key = (str(real), st.st_size, st.st_mtime)
                kind = image_kind(real) or ("llm" if real.suffix.lower() == ".gguf" else None)
                if kind is None:
                    continue
                if key not in self.cache:
                    try:
                        if real.suffix.lower() == ".gguf":
                            self.cache[key] = summarize_gguf(real, read_gguf(real), kind)
                        elif real.suffix.lower() == ".safetensors":
                            self.cache[key] = summarize_safetensors(real, read_safetensors(real), kind)
                        else:
                            self.cache[key] = {"kind": kind, "format": real.suffix[1:], "name": real.stem}
                    except Exception as e:  # noqa: BLE001
                        self.cache[key] = {"kind": kind, "broken": str(e), "name": real.stem}
                files.append({**self.cache[key], "path": str(real), "file": real.name,
                              "links": sorted(p for p in seen if p != str(real)),
                              "size": st.st_size, "mtime": st.st_mtime})
            self.result = {"files": files, "scanned": time.time(),
                           "roots": {"llm": [str(r) for r in LLM_ROOTS], "image": str(IMAGE_ROOT),
                                     "llm_downloads": str(LLM_DOWNLOADS),
                                     "models_yaml": str(MODELS_YAML)}}
            return self.result


# ---------------------------------------------------------------------------
# Downloads ("Add model")
# ---------------------------------------------------------------------------

SHARD = re.compile(r"^(.*-)(\d{5})-of-(\d{5})(\.gguf)$")
HF_HOSTS = {"huggingface.co", "hf.co"}
HF_TOKEN = Path(os.environ.get("HF_TOKEN_PATH", "~/.cache/huggingface/token")).expanduser()
DOWNLOAD_EXT = (".gguf", ".safetensors")


def download_urls(url):
    """The files to download for a link: [(url, file name)]. A Hugging Face page link (/blob/)
    becomes its download link (/resolve/), and a split GGUF (-00001-of-00003.gguf) brings all
    its parts. Raises ValueError for anything else."""
    u = urlparse(url.strip())
    if u.scheme != "https" or not u.netloc:
        raise ValueError("give an https:// link to a .gguf or .safetensors file")
    path = u.path
    if u.netloc in HF_HOSTS:
        path = path.replace("/blob/", "/resolve/", 1)
    name = urllib.parse.unquote(path.rsplit("/", 1)[-1])
    if not name.lower().endswith(DOWNLOAD_EXT) or "/" in name or name.startswith("."):
        raise ValueError("the link must end with a .gguf or .safetensors file name")
    base = f"https://{u.netloc}{path.rsplit('/', 1)[0]}/"
    if m := SHARD.match(name):
        count = int(m[3])
        if not 1 <= count <= 99:
            raise ValueError("too many parts")
        names = [f"{m[1]}{i:05d}-of-{m[3]}{m[4]}" for i in range(1, count + 1)]
    else:
        names = [name]
    return [(base + urllib.parse.quote(n), n) for n in names]


class SameHostAuth(urllib.request.HTTPRedirectHandler):
    """urllib keeps every header on a redirect: drop the Hugging Face token when it leaves the
    host it was meant for (HF's CDN links are signed, they don't need it)."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new is not None and urlparse(newurl).netloc != urlparse(req.full_url).netloc:
            new.remove_header("Authorization")
        return new


OPENER = urllib.request.build_opener(SameHostAuth)


def download_folder(kind):
    return LLM_DOWNLOADS if kind == "llm" else IMAGE_ROOT / KIND_FOLDER[kind]


class Downloads:
    """Each download in a thread. A file is written as <name>.part (the same link given again
    resumes it) and renamed when complete, then the files are rescanned."""

    def __init__(self, files):
        self.files = files
        self.live = None  # set in main(): gives llama-swap's command line, to validate models.yaml
        self.items = {}  # id -> state, shown on the page
        self.lock = threading.Lock()
        self.next_id = 1

    def list(self):
        with self.lock:
            return [{k: v for k, v in d.items() if not k.startswith("_")} for d in self.items.values()]

    def add(self, url, kind, register=False):
        if kind != "llm" and kind not in KIND_FOLDER:
            raise ValueError("unknown kind of model")
        files = download_urls(url)
        if kind != "llm" and len(files) > 1:
            raise ValueError("split files are only for GGUF language models")
        folder = download_folder(kind)
        folder.mkdir(parents=True, exist_ok=True)
        with self.lock:
            busy = {d["file"] for d in self.items.values() if d["state"] in ("waiting", "downloading")}
            todo = [(u, n) for u, n in files if n not in busy and not (folder / n).exists()]
            if not todo:
                raise ValueError("already there" if all((folder / n).exists() for _, n in files) else "already downloading")
            names = {n for _, n in todo}
            for old in [i for i, d in self.items.items() if names & set(d["files"])]:
                del self.items[old]  # a stopped or failed try of these files is replaced
            d = {"id": self.next_id, "url": url, "file": todo[0][1], "files": [n for _, n in todo], "kind": kind,
                 "folder": str(folder), "state": "waiting", "done": 0, "total": None, "speed": 0, "error": None,
                 "started": time.time(), "_cancel": threading.Event(),
                 "_first": sorted(n for _, n in files)[0],
                 "register": bool(register) and kind in REGISTER_KINDS, "model_id": None, "register_error": None}
            self.items[self.next_id] = d
            self.next_id += 1
        threading.Thread(target=self._run, args=(d, folder, todo), daemon=True).start()
        return d["id"]

    def cancel(self, id_):
        with self.lock:
            d = self.items.get(id_)
            if not d:
                return False
            if d["state"] in ("waiting", "downloading"):
                d["_cancel"].set()
            else:
                del self.items[id_]  # a finished one: just clears it from the list
            return True

    def _run(self, d, folder, todo):
        try:
            sizes = [self._size(u) for u, _ in todo]
            d["total"] = sum(sizes) if None not in sizes else None
            free = shutil.disk_usage(folder).free
            partial = sum((folder / (n + ".part")).stat().st_size for _, n in todo if (folder / (n + ".part")).exists())
            if d["total"] and d["total"] - partial > free - (1 << 30):
                raise OSError(f"not enough disk space ({free >> 30} GiB free)")
            d["state"] = "downloading"
            done_before = 0
            for url, name in todo:
                d["file"] = name
                self._fetch(d, folder, url, name, done_before)
                done_before += (folder / name).stat().st_size
            d["state"] = "done"
            if d["register"]:
                try:
                    base = arg_value(self.live.swap_argv if self.live else [], "--config", "-config")
                    d["model_id"] = register_model(d["_first"], d["kind"], base)
                except (ValueError, OSError, subprocess.SubprocessError) as e:
                    d["register_error"] = str(e)
        except Exception as e:  # noqa: BLE001
            d["state"] = "cancelled" if d["_cancel"].is_set() else "failed"
            if not d["_cancel"].is_set():
                d["error"] = str(e)
        d["speed"] = 0
        self.files.scan()

    def _request(self, url, **headers):
        if urlparse(url).netloc in HF_HOSTS:
            try:
                if token := HF_TOKEN.read_text().strip():
                    headers["Authorization"] = f"Bearer {token}"  # gated models
            except OSError:
                pass
        return urllib.request.Request(url, headers={"User-Agent": "models-monitor", **headers})

    def _size(self, url):
        req = self._request(url)
        req.method = "HEAD"
        try:
            with OPENER.open(req, timeout=20) as res:
                n = res.headers.get("Content-Length")
                return int(n) if n else None
        except urllib.error.HTTPError as e:
            raise OSError({401: "this model needs a Hugging Face login (gated)", 403: "access refused (gated model?)",
                           404: "no file at this link"}.get(e.code, f"HTTP {e.code}")) from None

    def _fetch(self, d, folder, url, name, done_before):
        part = folder / (name + ".part")
        have = part.stat().st_size if part.exists() else 0
        req = self._request(url, **({"Range": f"bytes={have}-"} if have else {}))
        with OPENER.open(req, timeout=30) as res:
            if have and res.status != 206:
                have = 0  # the server ignored the range: start over
            last_t, last_n = time.time(), done_before + have
            with open(part, "ab" if have else "wb") as f:
                while chunk := res.read(1 << 20):
                    if d["_cancel"].is_set():
                        raise InterruptedError
                    f.write(chunk)
                    have += len(chunk)
                    d["done"] = done_before + have
                    now = time.time()
                    if now - last_t >= 1:
                        d["speed"] = (d["done"] - last_n) / (now - last_t)
                        last_t, last_n = now, d["done"]
        if not _valid_part(part, name):
            part.unlink()
            raise OSError(f"{name} isn't a model file (an error page?)")
        os.replace(part, folder / name)


def _valid_part(part, name):
    """The download is a GGUF / safetensors file, not an error page."""
    with open(part, "rb") as f:
        head = f.read(9)
    if name.lower().endswith(".gguf"):
        return head[:4] == b"GGUF"
    return len(head) == 9 and 2 <= struct.unpack("<Q", head[:8])[0] <= 200 << 20 and head[8:9] == b"{"


# ---------------------------------------------------------------------------
# llama-swap
# ---------------------------------------------------------------------------

KEY_FILE = Path(os.environ.get("LLAMA_API_KEY_FILE", "~/dev/ai/llama-funnel/api-key")).expanduser()


def api_key():
    try:
        return KEY_FILE.read_text().strip() or None
    except OSError:
        return None


def parse_time(s):
    """RFC 3339 (llama-swap's timestamps, with or without nanoseconds) -> epoch seconds."""
    if not s:
        return None
    s = re.sub(r"(\.\d{6})\d+", r"\1", s).replace("Z", "+00:00")
    try:
        return datetime.fromisoformat(s).timestamp()
    except ValueError:
        return None


def expand_macros(text, macros):
    """llama-swap's ${name} macros (a macro may use another); ${PORT} and ${env.*} stay."""
    for _ in range(5):
        new = re.sub(r"\$\{([\w.-]+)\}", lambda m: macros.get(m[1], m[0]), text)
        if new == text:
            break
        text = new
    return text


def read_swap_config(path, config_dir=None):
    """{model id: {"cmd": ..., "ttl": ...}} and the global TTL, out of llama-swap's config (the
    one Nix writes: settings and macros) and the *.yaml files of its -config-dir (the models,
    config/models.yaml). Macros are expanded in each cmd."""
    base = read_yaml(path) if path else {}
    models = dict(base.get("models") or {}) if isinstance(base.get("models"), dict) else {}
    macros = dict(base.get("macros") or {}) if isinstance(base.get("macros"), dict) else {}
    if config_dir and Path(config_dir).is_dir():
        for f in sorted(Path(config_dir).glob("*.y*ml")):
            extra = read_yaml(f)
            if isinstance(extra.get("macros"), dict):
                macros.update(extra["macros"])
            if isinstance(extra.get("models"), dict):
                models.update(extra["models"])
    for cfg in models.values():
        if "cmd" in cfg:
            cfg["cmd"] = expand_macros(cfg["cmd"], macros)
    ttl = base.get("globalTTL", "0")
    return models, int(ttl) if isinstance(ttl, str) and ttl.isdigit() else 0


class Swap:
    """llama-swap's state, kept up to date from its event stream (/api/events)."""

    def __init__(self, base, history):
        self.base = base.rstrip("/")
        self.history = history
        self.lock = threading.Lock()
        self.connected = False
        self.error = None
        self.status = {}    # model id -> modelStatus entry
        self.inflight = {}  # request id -> entry
        self.listed = ([], 0.0)  # (/v1/models data, time)
        self.act = ([], 0.0)
        self.wake = threading.Event()  # a request finished (or llama-swap is back): record it
        self.tries = {}  # activity id -> failed capture reads
        threading.Thread(target=self._events, daemon=True).start()
        threading.Thread(target=self._recorder, daemon=True).start()

    def _headers(self):
        headers = {"User-Agent": "models-monitor"}
        if key := api_key():
            headers["Authorization"] = f"Bearer {key}"
        return headers

    def request(self, path, body=None, timeout=10, raw=False):
        headers = self._headers()
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(self.base + path, data=data, headers=headers)
        with urllib.request.urlopen(req, timeout=timeout) as res:
            out = res.read()
        return out if raw else json.loads(out or b"null")

    def _events(self):
        while True:
            try:
                req = urllib.request.Request(self.base + "/api/events",
                                             headers={**self._headers(), "Accept": "text/event-stream"})
                with urllib.request.urlopen(req, timeout=90) as res:
                    with self.lock:
                        self.connected, self.error = True, None
                    self.wake.set()  # llama-swap may be new: record what it has
                    for raw in res:
                        line = raw.decode("utf-8", "replace").strip()
                        if line.startswith("data:"):
                            self._on(json.loads(line[5:]))
            except Exception as e:  # noqa: BLE001  (idle for 90 s counts too: reconnect)
                with self.lock:
                    self.connected = False
                    self.error = str(getattr(e, "reason", e))
            time.sleep(3)

    def _on(self, env):
        try:
            data = json.loads(env.get("data") or "null")
        except ValueError:
            return
        with self.lock:
            if env.get("type") == "modelStatus" and isinstance(data, list):
                self.status = {m["id"]: m for m in data if isinstance(m, dict) and "id" in m}
            elif env.get("type") == "inflight" and isinstance(data, dict):
                op = data.get("operation")
                if op == "snapshot":
                    self.inflight = {str(r["id"]): r for r in data.get("requests") or []}
                elif op == "upsert" and isinstance(data.get("request"), dict):
                    self.inflight[str(data["request"]["id"])] = data["request"]
                elif op == "remove":
                    self.inflight.pop(str(data.get("id")), None)
            elif env.get("type") == "activity":
                self.act = (self.act[0], 0.0)  # a request finished: read the activity again
                self.wake.set()

    def models(self):
        """/v1/models (names, kinds), kept 30 s."""
        data, at = self.listed
        if time.monotonic() - at > 30 or not data:
            try:
                data = self.request("/v1/models").get("data", [])
                self.listed = (data, time.monotonic())
            except Exception:  # noqa: BLE001
                pass
        return data

    def snapshot(self):
        with self.lock:
            return {"connected": self.connected, "error": self.error, "status": dict(self.status),
                    "inflight": list(self.inflight.values())}

    def activity(self, limit=40):
        """The last requests, read again only when one finished (or after 30 s)."""
        data, at = self.act
        if time.monotonic() - at > 30:
            try:
                data = self.request("/api/metrics/activity", timeout=5).get("data", [])
                data.sort(key=lambda a: a.get("id", 0), reverse=True)
                data = data[:limit]
                self.act = (data, time.monotonic())
            except Exception:  # noqa: BLE001
                pass
        return data

    def _recorder(self):
        """Saves each finished request, with its capture, in the history database. Run on every
        activity event, so it gets there before llama-swap's capture buffer drops it."""
        while True:
            self.wake.wait(60)
            self.wake.clear()
            try:
                data = self.request("/api/metrics/activity", timeout=10).get("data", [])
            except Exception:  # noqa: BLE001  (down: the next event or minute tries again)
                continue
            for a in sorted(data, key=lambda a: a.get("id", 0)):
                try:
                    self._record(a)
                except Exception as e:  # noqa: BLE001
                    print(f"history: request {a.get('id')} not saved: {e}", flush=True)

    def _record(self, a):
        at = parse_time(a.get("timestamp"))
        if at is None or self.history.has(a, at):
            return
        capture = None
        if a.get("has_capture"):
            rid = a.get("id")
            try:
                capture = self.request(f"/api/captures/{rid}", timeout=10)
            except Exception:  # noqa: BLE001  (llama-swap busy: try again next time, 3 times)
                self.tries[rid] = self.tries.get(rid, 0) + 1
                if self.tries[rid] < 3:
                    self.wake.set()
                    return
            self.tries.pop(rid, None)
        ip = str(a.get("src") or "").removeprefix("ip:") or None
        self.history.add(a, at, client_name((capture or {}).get("req_headers"), ip), capture)

    def log(self, model, seconds=1.0):
        """The model's recent log: its stream's history, read for a moment."""
        req = urllib.request.Request(f"{self.base}/logs/stream/{urllib.parse.quote(model, safe='')}",
                                     headers=self._headers())
        out, end = b"", time.monotonic() + seconds
        try:
            with urllib.request.urlopen(req, timeout=seconds) as res:
                while time.monotonic() < end and len(out) < 1 << 20:
                    chunk = res.read1(65536)
                    if not chunk:
                        break
                    out += chunk
        except (TimeoutError, OSError):
            pass
        return out.decode("utf-8", "replace")[-60000:]


# Which app sent a request, from its User-Agent
CLIENTS = [(r"^imagegen", "imagegen"), (r"opencode|ai-sdk", "opencode"), (r"^fireside", "Fireside"), (r"^nova", "Nova"),
           (r"^models-monitor", "Models monitor"), (r"^curl", "curl"),
           (r"aiohttp", "Open WebUI"),  # its only header: Python/3.x aiohttp/3.x
           (r"Python-urllib", "a Python script"),
           (r"Mozilla", "a browser")]


def client_name(headers, ip):
    ua = (headers or {}).get("User-Agent", "")
    for pat, name in CLIENTS:
        if re.search(pat, ua, re.I):
            return name
    return ua.split("/")[0][:40] or ip or "?"


# ---------------------------------------------------------------------------
# GPU and processes
# ---------------------------------------------------------------------------

def gpus():
    out = []
    for card in sorted(Path("/sys/class/drm").glob("card[0-9]*")):
        dev = card / "device"
        if "-" in card.name or not (dev / "mem_info_vram_total").exists():
            continue
        g = {"card": card.name, "pdev": os.path.basename(os.path.realpath(dev)),
             "vram_total": num(dev / "mem_info_vram_total"), "vram_used": num(dev / "mem_info_vram_used"),
             "gtt_total": num(dev / "mem_info_gtt_total"), "gtt_used": num(dev / "mem_info_gtt_used"),
             "busy": num(dev / "gpu_busy_percent"), "name": read(dev / "product_name")}
        for hw in (dev / "hwmon").glob("hwmon*"):
            for t in hw.glob("temp*_input"):
                label = read(str(t).replace("_input", "_label")) or t.name
                g.setdefault("temps", {})[label] = num(t) / 1000 if num(t) is not None else None
            power = num(hw / "power1_average") or num(hw / "power1_input")
            if power is not None:
                g["power"] = power / 1e6
                g["power_cap"] = (num(hw / "power1_cap") or 0) / 1e6 or None
        out.append(g)
    return out


def lspci_names():
    """pdev -> marketing name (sysfs has none for consumer AMD cards)."""
    try:
        res = subprocess.run(["lspci", "-mm"], capture_output=True, text=True, timeout=5)
    except (OSError, subprocess.SubprocessError):
        return {}
    names = {}
    for line in res.stdout.splitlines():
        parts = shlex.split(line)
        if len(parts) >= 4 and ("VGA" in parts[1] or "Display" in parts[1]):
            names["0000:" + parts[0]] = parts[3]
    return names


def proc_stat(pid):
    raw = read(f"/proc/{pid}/stat")
    if not raw:
        return None
    rest = raw[raw.rfind(")") + 2:].split()
    return {"ppid": int(rest[1]), "cpu_ticks": int(rest[11]) + int(rest[12]), "start_ticks": int(rest[19]),
            "rss": int(rest[21]) * PAGE}


def cmdline(pid):
    try:
        return Path(f"/proc/{pid}/cmdline").read_bytes().decode(errors="replace").split("\0")[:-1]
    except OSError:
        return []


def proc_name(pid, argv):
    """argv[0] without the nix wrapper dressing (.kitty-wrapped -> kitty)."""
    base = os.path.basename(argv[0].split(" ")[0]) if argv else ""
    base = re.sub(r"^\.|-wrapped$", "", base)
    return base or read(f"/proc/{pid}/comm") or "?"


def unit_of(pid):
    last = (read(f"/proc/{pid}/cgroup") or "").split("/")[-1]
    return last if last.endswith((".service", ".scope")) else None


def gpu_clients():
    """pid -> {vram, gtt} from the DRM fdinfo of every process I can read. Each DRM client
    (an open of /dev/dri/*) is counted once, for the first process that holds it."""
    seen, per_pid = set(), {}
    for entry in os.scandir("/proc"):
        if not entry.name.isdigit():
            continue
        pid = int(entry.name)
        try:
            fds = os.scandir(f"/proc/{pid}/fd")
        except OSError:
            continue
        with fds:
            for fd in fds:
                try:
                    if not os.readlink(fd.path).startswith("/dev/dri/"):
                        continue
                    info = Path(f"/proc/{pid}/fdinfo/{fd.name}").read_text()
                except OSError:
                    continue
                fields = {}
                for line in info.splitlines():
                    k, _, v = line.partition(":")
                    fields[k.strip()] = v.strip()
                cid = (fields.get("drm-pdev"), fields.get("drm-client-id"))
                if not cid[1] or cid in seen:
                    continue
                seen.add(cid)
                kib = lambda k: int(fields.get(k, "0 KiB").split()[0]) * 1024  # noqa: E731
                d = per_pid.setdefault(pid, {"vram": 0, "gtt": 0, "pdev": cid[0]})
                d["vram"] += kib("drm-memory-vram")
                d["gtt"] += kib("drm-memory-gtt")
    return per_pid


def listening_ports(pids):
    """pid -> [ports it listens on] (TCP)."""
    inodes = {}
    for f in ("/proc/net/tcp", "/proc/net/tcp6"):
        for line in (read(f) or "").splitlines()[1:]:
            cols = line.split()
            if len(cols) > 9 and cols[3] == "0A":  # LISTEN
                inodes[cols[9]] = int(cols[1].rsplit(":", 1)[1], 16)
    out = {}
    for pid in pids:
        try:
            for fd in os.scandir(f"/proc/{pid}/fd"):
                try:
                    link = os.readlink(fd.path)
                except OSError:
                    continue
                if link.startswith("socket:[") and link[8:-1] in inodes:
                    out.setdefault(pid, set()).add(inodes[link[8:-1]])
        except OSError:
            pass
    return {pid: sorted(p) for pid, p in out.items()}


def arg_value(argv, *names):
    for i, a in enumerate(argv):
        for n in names:
            if a == n and i + 1 < len(argv):
                return argv[i + 1]
            if a.startswith(n + "="):
                return a.split("=", 1)[1]
    return None


MODEL_FLAGS = {"-m", "--model", "--mmproj", "-mm", "--diffusion-model", "--llm", "--vae", "--t5xxl", "--clip_l",
               "--clip_g", "--taesd", "--upscale-model", "--control-net"}


def model_paths(argv):
    """The files a llama-server / sd-server command line loads."""
    return [argv[i + 1] for i, a in enumerate(argv[:-1]) if a in MODEL_FLAGS]


def server_units():
    """Every unit file whose ExecStart runs llama-server or sd-server (running or not)."""
    found = {}
    for d in UNIT_DIRS:
        try:
            entries = list(os.scandir(d))
        except OSError:
            continue
        for e in entries:
            if not e.name.endswith(".service") or e.name in found or e.name.startswith("llama-swap"):
                continue
            content = read(e.path) or ""
            for line in content.splitlines():
                if line.startswith("ExecStart=") and any(s in line for s in SERVERS):
                    try:
                        argv = shlex.split(line.split("=", 1)[1].lstrip("@-:+!"))
                    except ValueError:
                        argv = line.split("=", 1)[1].split()
                    desc = next((l.split("=", 1)[1] for l in content.splitlines() if l.startswith("Description=")), "")
                    found[e.name] = {"unit": e.name, "description": desc, "argv": argv, "files": model_paths(argv)}
                    break
    if found:
        try:
            res = subprocess.run(["systemctl", "--user", "show", "-p", "Id,ActiveState,SubState", *found],
                                 capture_output=True, text=True, timeout=5)
            for block in res.stdout.strip().split("\n\n"):
                props = dict(l.split("=", 1) for l in block.splitlines() if "=" in l)
                if props.get("Id") in found:
                    found[props["Id"]].update(state=props.get("ActiveState"), sub=props.get("SubState"))
        except (OSError, subprocess.SubprocessError):
            pass
    return sorted(found.values(), key=lambda u: u["unit"])


class Live:
    """GPU, processes and llama-swap, sampled at most once a second (shared by every viewer)."""

    def __init__(self, swap):
        self.swap = swap
        self.prev = {}  # pid -> (cpu_ticks, time)
        self.lock = threading.Lock()
        self.sample_lock = threading.Lock()
        self.compute_lock = threading.Lock()
        self.names = lspci_names()
        self.boot = time.time() - float(read("/proc/uptime", "0").split()[0])
        self.pool = ThreadPoolExecutor(4)
        self.last = (0.0, None)
        self.swap_argv = []  # llama-swap's command line, last seen

    def sample(self):
        with self.lock:
            if self.last[1] is not None and time.monotonic() - self.last[0] < 1:
                return self.last[1]
        with self.compute_lock:
            with self.lock:  # sampled while this one waited
                if self.last[1] is not None and time.monotonic() - self.last[0] < 1:
                    return self.last[1]
            data = self._sample()
            with self.lock:
                self.last = (time.monotonic(), data)
        return data

    def cpu_percent(self, pid, ticks):
        now = time.monotonic()
        prev = self.prev.get(pid)
        self.prev[pid] = (ticks, now)
        if not prev or now - prev[1] < 0.2:
            return None
        return round(100 * (ticks - prev[0]) / TICKS / (now - prev[1]), 1)

    def outside_api(self, s):
        """A llama-server outside llama-swap: its /props (context, model, sleeping)."""
        if s["name"] != "llama-server" or not s["port"]:
            return s
        try:
            req = urllib.request.Request(f"http://127.0.0.1:{s['port']}/props")
            if key := api_key():
                req.add_header("Authorization", f"Bearer {key}")
            with urllib.request.urlopen(req, timeout=1.5) as res:
                props = json.loads(res.read())
            s["props"] = {"n_ctx": (props.get("default_generation_settings") or {}).get("n_ctx"),
                          "slots": props.get("total_slots"), "sleeping": props.get("is_sleeping")}
        except Exception as e:  # noqa: BLE001
            s["api_error"] = str(getattr(e, "reason", e))
        return s

    def _sample(self):
        with self.sample_lock:
            now = time.time()
            gpu = gpus()
            for g in gpu:
                g["name"] = g.get("name") or self.names.get(g["pdev"])
            clients = gpu_clients()

            # llama-swap itself, and every llama-server / sd-server (its children or not)
            swap_pid, swap_argv, procs = None, [], []
            for entry in os.scandir("/proc"):
                if not entry.name.isdigit():
                    continue
                argv = cmdline(entry.name)
                name = os.path.basename(argv[0]) if argv else ""
                if name == "llama-swap":
                    swap_pid, swap_argv = int(entry.name), argv
                elif name in SERVERS:
                    st = proc_stat(entry.name)
                    if st:
                        pid = int(entry.name)
                        procs.append({"pid": pid, "ppid": st["ppid"], "name": name, "argv": argv,
                                      "unit": unit_of(pid), "rss": st["rss"],
                                      "cpu": self.cpu_percent(pid, st["cpu_ticks"]),
                                      "started": self.boot + st["start_ticks"] / TICKS,
                                      "vram": clients.get(pid, {}).get("vram", 0),
                                      "gtt": clients.get(pid, {}).get("gtt", 0),
                                      "files": model_paths(argv)})
            ports = listening_ports([p["pid"] for p in procs])
            for p in procs:
                p["port"] = (ports.get(p["pid"]) or [None])[0]
            for pid in list(self.prev):
                if not Path(f"/proc/{pid}").exists():
                    del self.prev[pid]

            # llama-swap's models, with the process running each one
            config, ttl = {}, 0
            self.swap_argv = swap_argv
            if swap_pid:
                config, ttl = read_swap_config(arg_value(swap_argv, "--config", "-config"),
                                               arg_value(swap_argv, "--config-dir", "-config-dir"))
            snap = self.swap.snapshot()
            listed = {m["id"]: m for m in self.swap.models()}
            activity = self.swap.activity()
            last_use = {}
            for a in activity:
                t = parse_time(a.get("timestamp"))
                if t and t > last_use.get(a.get("model"), 0):
                    last_use[a["model"]] = t
            busy = {r.get("model") for r in snap["inflight"]}
            children = [p for p in procs if p["ppid"] == swap_pid]
            models = []
            for mid in sorted(set(listed) | set(snap["status"]) | set(config)):
                st, ls, cf = snap["status"].get(mid, {}), listed.get(mid, {}), config.get(mid, {})
                state = st.get("state") or (ls.get("status") or {}).get("value") or "stopped"
                cmd = cf.get("cmd", "")
                try:
                    argv = shlex.split(cmd)
                except ValueError:
                    argv = cmd.split()
                files = model_paths(argv)
                proc = None
                if state != "stopped":
                    # ${PORT} is only known once running: find the process by the files it loads
                    proc = next((p for p in children if files and p["files"] == files), None)
                    if proc:
                        proc["swap_model"] = mid
                ttl_cf = str(cf.get("ttl", ""))
                model_ttl = int(ttl_cf) if ttl_cf.isdigit() else ttl
                ready = parse_time(st.get("readySince"))
                idle_since = max(filter(None, [ready, last_use.get(mid)]), default=None)
                kind = ((ls.get("meta") or {}).get("llamaswap") or {}).get("kind") or (
                    "image" if "sd-server" in cmd else "text")
                models.append({
                    "id": mid, "name": st.get("name") or ls.get("name") or mid, "kind": kind, "state": state,
                    "ready_since": ready, "in_use": mid in busy, "ttl": model_ttl, "last_use": last_use.get(mid),
                    "unload_at": idle_since + model_ttl if (state == "ready" and model_ttl and idle_since
                                                            and mid not in busy) else None,
                    "argv": argv, "files": files,
                    # entries are never removed on their own: a file deleted or renamed shows here
                    "missing": [f for f in files if not os.path.exists(f)],
                    "process": {k: proc[k] for k in ("pid", "port", "rss", "cpu", "vram", "gtt", "started")} if proc else None,
                })

            states = {m["id"]: m["state"] for m in models}
            inflight = []
            for r in sorted(snap["inflight"], key=lambda r: r.get("timestamp", "")):
                started = parse_time(r.get("timestamp"))
                inflight.append({
                    "id": str(r.get("id")), "model": r.get("model"), "path": r.get("req_path"),
                    "client": client_name(r.get("req_headers"), r.get("remote_ip")), "ip": r.get("remote_ip"),
                    "started": started, "elapsed": now - started if started else None,
                    "phase": ("answering" if r.get("resp_headers") else
                              "running" if states.get(r.get("model")) == "ready" else "waiting"),
                })

            outside = list(self.pool.map(self.outside_api, [p for p in procs if p["ppid"] != swap_pid]))
            by_pid = {p["pid"]: p for p in procs}
            gpu_procs = []
            for pid, c in sorted(clients.items(), key=lambda kv: -kv[1]["vram"]):
                if c["vram"] < 1 << 20 and pid not in by_pid:
                    continue
                argv = cmdline(pid)
                p = by_pid.get(pid)
                gpu_procs.append({"pid": pid, "name": proc_name(pid, argv), "cmd": " ".join(argv)[:300],
                                  "vram": c["vram"], "gtt": c["gtt"], "unit": unit_of(pid),
                                  "role": "swap" if p and p.get("swap_model") else "outside" if p else "other",
                                  "model": p.get("swap_model") if p else None})

            mem = {}
            for line in (read("/proc/meminfo") or "").splitlines():
                k, _, v = line.partition(":")
                mem[k] = int(v.split()[0]) * 1024
            return {
                "time": now,
                "home": str(HOME),
                "gpus": gpu,
                "gpu_procs": gpu_procs,
                "ram": {"total": mem.get("MemTotal"), "available": mem.get("MemAvailable")},
                "swap": {"running": bool(swap_pid), "connected": snap["connected"], "error": snap["error"],
                         "url": self.swap.base, "ttl": ttl, "models": models, "inflight": inflight,
                         "history": self.swap.history.count(),
                         "activity": [{
                             "key": a["key"], "time": a["time"], "model": a["model"], "who": a["who"],
                             "path": a["path"], "status": a["status"], "duration": a["duration_ms"],
                             "captured": bool(a["has_capture"]),
                             "tokens": {k: a[k] for k in
                                        ("input_tokens", "output_tokens", "tokens_per_second", "prompt_per_second")},
                         } for a in self.swap.history.recent()]},
                "outside": [{k: v for k, v in p.items() if k != "ppid"} for p in outside],
                "units": server_units(),
            }


# ---------------------------------------------------------------------------
# HTTP
# ---------------------------------------------------------------------------

# Who may do what. A request straight to 127.0.0.1:8480 comes from this PC: everything. One
# through the websites hub (nginx always sets X-Forwarded-Proto) is from anyone on the internet
# once the site is public, so the hub says who it is (GET /api/me with its hub_session cookie):
#   "private"            sees everything (paths, command lines, logs, downloads)
#   "private" + "start"  may also act: load / unload, cancel a request, Add model, Rescan
# Everyone else gets a read-only page without the private details. The hub not answering = nobody.
HUB_ME = os.environ.get("MODELS_MONITOR_HUB_ME", "http://127.0.0.1:7420/api/me")
# "in": may open the page at all. Signed out = nothing but the way to the portal's sign-in.
NOBODY = {"full": False, "act": False, "login": None, "in": False}
FULL = {"full": True, "act": True, "login": None, "in": True}
_viewers = {}  # Cookie header -> (time, access)
_viewers_lock = threading.Lock()


def hub_session(cookie_header):
    """The hub's session cookie alone: the other cookies of the address (Life Manager's…) stay here."""
    jar = SimpleCookie()
    try:
        jar.load(cookie_header or "")
    except CookieError:
        return None
    value = jar["hub_session"].value if "hub_session" in jar else ""
    return value if re.fullmatch(r"[A-Za-z0-9_\-]{16,128}", value) else None


def hub_access(cookie_header):
    session = hub_session(cookie_header)
    if not session:
        return NOBODY  # no hub session: nobody, without asking the hub
    with _viewers_lock:
        hit = _viewers.get(session)
        if hit and time.monotonic() - hit[0] < 10:
            return hit[1]
    try:
        req = urllib.request.Request(HUB_ME, headers={"Cookie": f"hub_session={session}"})
        with urllib.request.urlopen(req, timeout=3) as res:
            me = json.loads(res.read())
        perms = set(me.get("perms") or [])
        login = me.get("login") or None
        access = {"full": bool(login) and "private" in perms, "act": bool(login) and {"private", "start"} <= perms,
                  "login": login, "in": bool(login)}
    except Exception:  # noqa: BLE001
        return NOBODY  # not cached: the next request asks again
    with _viewers_lock:
        if len(_viewers) > 1000:
            _viewers.clear()
        _viewers[session] = (time.monotonic(), access)
    return access


_seen = {}  # (login, ip, what) -> when it was last written to the journal
_seen_lock = threading.Lock()


def note(login, ip, what, every=1800):
    """One line in the journal (journalctl --user -u hub-models-monitor): who opened the page or
    was refused something, and from where. The same login + IP + what once per `every` seconds."""
    key = (login, ip, what)
    with _seen_lock:
        if time.monotonic() - _seen.get(key, -every) < every:
            return
        if len(_seen) > 5000:
            _seen.clear()
        _seen[key] = time.monotonic()
    print(f"{login or '(signed out)'} from {ip or '?'}: {what}", flush=True)


def redact(value):
    """For visitors: the home folder becomes ~ everywhere in the answer."""
    home = str(HOME)
    if isinstance(value, str):
        return value.replace(home, "~")
    if isinstance(value, list):
        return [redact(v) for v in value]
    if isinstance(value, dict):
        return {redact(k): redact(v) for k, v in value.items()}
    return value


SECRET = re.compile(r"(api-key|token|ssl-key|password)", re.I)


def clean_argv(argv):
    """A command line without secrets: the value after --api-key-file & co is hidden."""
    out, hide = [], False
    for a in argv:
        if hide:
            out.append("…")
            hide = False
        elif SECRET.search(a):
            out.append(a.split("=", 1)[0] + "=…" if "=" in a else a)
            hide = "=" not in a
        else:
            out.append(a)
    return out


KNOWN_CLIENTS = {name for _, name in CLIENTS}


def public_who(name):
    """For visitors: an app from the known list, never an IP or a raw User-Agent."""
    return name if name in KNOWN_CLIENTS else "another app"


def public_gpu_procs(procs):
    """For visitors: the model servers by name, the desktop's apps only as one total (which apps
    are open, a game, a browser, is nobody else's business)."""
    shown = [{k: v for k, v in p.items() if k not in ("cmd", "unit")} for p in procs if p["role"] != "other"]
    desktop = [p for p in procs if p["role"] == "other"]
    if desktop:
        shown.append({"pid": None, "name": "Desktop and apps", "role": "other", "model": None,
                      "vram": sum(p["vram"] for p in desktop), "gtt": sum(p["gtt"] or 0 for p in desktop)})
    return sorted(shown, key=lambda p: -p["vram"])


def public_live(data):
    """/api/live as a visitor sees it: no other apps' command lines, names or IPs, no download
    state, and ~ instead of the home folder."""
    swap = data["swap"]
    return redact({
        **data,
        "home": "~",
        "swap": {**swap,
                 "inflight": [{**{k: v for k, v in r.items() if k != "ip"}, "client": public_who(r["client"])}
                              for r in swap["inflight"]],
                 "activity": [{**a, "who": public_who(a.get("who"))} for a in swap["activity"]],
                 "models": [{**m, "argv": clean_argv(m["argv"])} for m in swap["models"]]},
        "outside": [{**p, "argv": clean_argv(p["argv"])} for p in data["outside"]],
        "gpu_procs": public_gpu_procs(data["gpu_procs"]),
        "units": [{**u, "argv": clean_argv(u["argv"])} for u in data["units"]],
        "downloads": [],
    })


CSP = ("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
       "connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'")


class Handler(SimpleHTTPRequestHandler):
    files: Files
    live: Live
    swap: Swap
    downloads: Downloads
    port: int

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(HERE / "public"), **kw)

    def log_message(self, fmt, *args):
        pass

    def _host_ok(self):
        # Blocks DNS rebinding: only answer to our own loopback names
        host = (self.headers.get("Host") or "").lower()
        return host in {f"127.0.0.1:{self.port}", f"localhost:{self.port}"}

    def _access(self):
        if not self._proxied():
            return FULL  # straight from this PC
        return hub_access(self.headers.get("Cookie"))

    def _proxied(self):
        return any(self.headers.get(h) for h in ("X-Forwarded-Proto", "X-Forwarded-Host", "X-Forwarded-For"))

    def _ip(self):
        # tailscaled's X-Forwarded-For (the visitor's address), passed on by nginx
        return (self.headers.get("X-Forwarded-For") or "").split(",")[0].strip()[:64] or None

    def _signed_out(self):
        """Signed out: no data at all, the page goes to the portal's sign-in."""
        return self._json({"error": "sign in on the portal to open the Models monitor", "signin": True}, 401)

    def _json(self, data, code=200):
        body = json.dumps(data).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def end_headers(self):
        if not self.path.startswith("/api/"):
            self.send_header("Cache-Control", "no-cache")
        # The page shares the hub's address: a script injected here could use the hub as Alex.
        # Only our own files run (no inline script); style attributes are drawn by app.js.
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "same-origin")
        super().end_headers()

    def do_GET(self):
        if not self._host_ok():
            return self._json({"error": "bad host"}, 403)
        url = urlparse(self.path)
        if not url.path.startswith("/api/"):
            return super().do_GET()
        access = self._access()
        if not access["in"]:
            return self._signed_out()
        if self._proxied() and url.path == "/api/live":
            perms = "can act" if access["act"] else "sees everything" if access["full"] else "read-only"
            note(access["login"], self._ip(), f"opened the Models monitor ({perms})")
        # login: the portal account looking (None straight from this PC)
        you = {"access": {"full": access["full"], "act": access["act"], "login": access["login"]}}
        if url.path == "/api/live":
            data = {**self.live.sample(), "downloads": self.downloads.list()}
            return self._json({**(data if access["full"] else public_live(data)), **you})
        if url.path == "/api/files":
            # A rescan reads every folder under the roots: only for the ones who may act
            refresh = "refresh=1" in url.query and access["act"]
            data = self.files.result if (self.files.result and not refresh) else self.files.scan()
            return self._json({**(data if access["full"] else redact(data)), **you})
        if url.path == "/api/request":
            if not access["full"]:
                note(access["login"], self._ip(), "REFUSED a request's contents (no private permission)", every=60)
                return self._json({"error": "your account may not read the requests (it needs the private permission)"}, 403)
            key = dict(urllib.parse.parse_qsl(url.query)).get("key", "")
            r = self.swap.history.get(int(key)) if key.isdigit() else None
            return self._json(r if r else {"error": "no such request"}, 200 if r else 404)
        if url.path == "/api/log":
            if not access["full"]:
                note(access["login"], self._ip(), "REFUSED a model's log (no private permission)", every=60)
                return self._json({"error": "your account may not read the logs (it needs the private permission)"}, 403)
            model = dict(urllib.parse.parse_qsl(url.query)).get("model", "")
            if model not in {m["id"] for m in self.live.sample()["swap"]["models"]}:
                return self._json({"error": "no such model"}, 404)
            return self._json({"log": self.swap.log(model)})
        return self._json({"error": "not found"}, 404)

    def do_POST(self):
        if not self._host_ok():
            return self._json({"error": "bad host"}, 403)
        access = self._access()
        if not access["in"]:
            return self._signed_out()
        if not access["act"]:
            note(access["login"], self._ip(), f"REFUSED POST {self.path[:80]} (no start permission)", every=60)
            return self._json({"error": "read-only: your account may not do this (it needs the private and start permissions)"}, 403)
        if self._proxied():
            note(access["login"], self._ip(), f"POST {self.path[:80]}", every=0)
        origin = self.headers.get("Origin")
        # Through the websites hub (nginx at <hub>/models-monitor/): the page's address is in X-Forwarded-Host
        if origin and urlparse(origin).netloc not in {self.headers.get("Host"), self.headers.get("X-Forwarded-Host")}:
            return self._json({"error": "bad origin"}, 403)
        if self.headers.get("Content-Type") != "application/json":
            return self._json({"error": "json only"}, 415)
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        except ValueError:
            return self._json({"error": "bad json"}, 400)

        try:
            if self.path == "/api/model":
                action, model = body.get("action"), body.get("model")
                if model not in {m["id"] for m in self.live.sample()["swap"]["models"]} or action not in ("load", "unload"):
                    return self._json({"error": "bad request"}, 400)
                q = urllib.parse.quote(model, safe="")
                if action == "unload":
                    self.swap.request(f"/api/models/unload/{q}", body={}, timeout=60, raw=True)
                else:
                    # Loading is any request to the model: in the background (big models take a minute)
                    threading.Thread(target=self._quiet, args=(f"/upstream/{q}/",), daemon=True).start()
                return self._json({"ok": True})
            if self.path == "/api/unload-all":
                self.swap.request("/api/models/unload", body={}, timeout=60, raw=True)
                return self._json({"ok": True})
            if self.path == "/api/request/cancel":
                rid = str(body.get("id", ""))
                if not rid.isdigit():
                    return self._json({"error": "bad request"}, 400)
                self.swap.request(f"/api/inflight/{rid}/cancel", body={}, timeout=10, raw=True)
                return self._json({"ok": True})
        except urllib.error.HTTPError as e:
            return self._json({"error": f"llama-swap answered {e.code}: {e.read().decode(errors='replace')[:200]}"}, 502)
        except Exception as e:  # noqa: BLE001
            return self._json({"error": f"llama-swap is not answering: {getattr(e, 'reason', e)}"}, 502)

        if self.path == "/api/download":
            if isinstance(body.get("cancel"), int):
                return self._json({"ok": self.downloads.cancel(body["cancel"])})
            if not isinstance(body.get("url"), str):
                return self._json({"error": "bad request"}, 400)
            try:
                return self._json({"ok": True, "id": self.downloads.add(body["url"], body.get("kind", "llm"),
                                                                       body.get("register") is True)})
            except (ValueError, OSError) as e:
                return self._json({"error": str(e)}, 400)
        return self._json({"error": "not found"}, 404)

    def _quiet(self, path):
        try:
            self.swap.request(path, timeout=900, raw=True)
        except Exception:  # noqa: BLE001  (a 404 from the server's root still means it's loaded)
            pass


def main():
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--port", type=int, default=8480)
    p.add_argument("--swap", default=os.environ.get("LLAMA_SWAP_URL", "http://127.0.0.1:8094"),
                   help="llama-swap's address (default: http://127.0.0.1:8094)")
    p.add_argument("--db", default=os.environ.get("MODELS_MONITOR_DB", DEFAULT_DB),
                   help=f"the requests history, SQLite (default: {DEFAULT_DB})")
    args = p.parse_args()

    Handler.files = Files()
    Handler.downloads = Downloads(Handler.files)
    Handler.swap = Swap(args.swap, History(args.db))
    Handler.live = Live(Handler.swap)
    Handler.downloads.live = Handler.live
    Handler.port = args.port
    threading.Thread(target=Handler.files.scan, daemon=True).start()  # warm the cache
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"Models monitor on http://localhost:{args.port}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
