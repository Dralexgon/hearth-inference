#!/usr/bin/env python3
"""llama-monitor: a local page to watch my llama.cpp models, servers and VRAM.

Run:  python3 server.py [--port 8480] [--models ~/dev/ai ...] [--download-to ~/dev/ai/llama/models]
Then open http://localhost:8480

What it reads (it only writes the router's load / unload, its fit-target, and the models
downloaded with "Add model"):
  - every .gguf under the model folders, with its metadata (parsed from the GGUF header)
  - every llama-server process (/proc), its arguments, its listening port and its API
    (/props, /slots, the router's /v1/models)
  - the llama-server units (user units, transient ones included), running or not
  - the GPU (amdgpu sysfs) and the VRAM of each process (DRM fdinfo)

Only listens on 127.0.0.1 and checks the Host header. Standard library only.
"""

import argparse
import configparser
import json
import os
import re
import shlex
import shutil
import struct
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

HERE = Path(__file__).resolve().parent
HOME = Path.home()
UID = os.getuid()
PAGE = os.sysconf("SC_PAGE_SIZE")
TICKS = os.sysconf("SC_CLK_TCK")

# Folders never walked into while looking for .gguf files.
SKIP_NAMES = {"node_modules", "__pycache__", ".venv", "venv", "site-packages", ".git", "target"}

# Where the llama-server units can be (the nix ones, mine, and the transient ones Fireside / Nova write).
UNIT_DIRS = [
    HOME / ".config/systemd/user",
    Path(f"/run/user/{UID}/systemd/user"),
    Path(f"/run/user/{UID}/systemd/transient"),
    Path("/etc/systemd/user"),
]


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
            # Arrays (token lists, merges, scores…): only their length matters here,
            # except small numeric ones (per-layer head counts, sliding window pattern…)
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
    """GGUF metadata + a summary of the tensors (count, parameters, types)."""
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
        params, types = 0, {}
        for _ in range(n_tensors):
            r.string(keep=False)
            dims = [r.take("<Q") for _ in range(r.take("<I"))]
            ttype = TENSOR_TYPES.get(r.take("<I"), "?")
            r.take("<Q")
            n = 1
            for d in dims:
                n *= d
            params += n
            types[ttype] = types.get(ttype, 0) + n
    return {"version": version, "tensors": n_tensors, "params": params, "tensor_types": types, "meta": meta}


def model_name(name, path):
    """general.name, unless it has nothing to do with the file (some exports say "Raw_Model")."""
    words = [w for w in re.split(r"[^a-z0-9.]+", (name or "").lower()) if len(w) >= 3]
    if not words or not any(w in path.name.lower() for w in words):
        return path.stem
    return name


def proc_name(pid, argv):
    """argv[0] without the nix wrapper dressing (.kitty-wrapped -> kitty); comm is cut at 15 chars."""
    # Some programs (Electron) rewrite their argv into one long string: keep its first word
    base = os.path.basename(argv[0].split(" ")[0]) if argv else ""
    base = re.sub(r"^\.|-wrapped$", "", base)
    return base or read(f"/proc/{pid}/comm") or "?"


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


def summarize(path, info):
    """The fields the page shows, out of the raw metadata."""
    m = info["meta"]
    arch = text(m.get("general.architecture")) or "?"
    a = lambda k: number(m.get(f"{arch}.{k}"))  # noqa: E731
    ftype = number(m.get("general.file_type"))
    template = text(m.get("tokenizer.chat_template")) or ""
    kind = "llm"
    if arch == "clip" or m.get("general.type") == "mmproj" or "mmproj" in path.name.lower():
        kind = "mmproj"
    elif "tokenizer.ggml.model" not in m:
        kind = "other"  # diffusion models, encoders without a tokenizer…
    heads = a("attention.head_count")
    kv_heads = a("attention.head_count_kv")
    flat = lambda v: v["array"] if isinstance(v, dict) and "array" in v else v  # noqa: E731
    tokens = number(m.get("tokenizer.ggml.tokens"))
    return {
        "kind": kind,
        "name": model_name(text(m.get("general.name")), path),
        "arch": arch,
        "basename": m.get("general.basename"),
        "size_label": m.get("general.size_label"),
        "finetune": m.get("general.finetune"),
        "quant": FILE_TYPES.get(ftype, f"type {ftype}") if ftype is not None else None,
        "params": info["params"],
        "tensors": info["tensors"],
        "tensor_types": dict(sorted(info["tensor_types"].items(), key=lambda kv: -kv[1])),
        "gguf_version": info["version"],
        "context_length": a("context_length"),
        "layers": a("block_count"),
        "embedding": a("embedding_length"),
        "feed_forward": flat(a("feed_forward_length")),
        "heads": flat(heads),
        "kv_heads": flat(kv_heads),
        "key_length": a("attention.key_length"),
        "sliding_window": a("attention.sliding_window"),
        "experts": a("expert_count"),
        "experts_used": a("expert_used_count"),
        "rope_base": a("rope.freq_base"),
        "rope_scaling": a("rope.scaling.type"),
        "vocab": tokens.get("array_len") if isinstance(tokens, dict) else None,
        "tokenizer": m.get("tokenizer.ggml.model"),
        "chat_template": template,
        "tools_in_template": "tool" in template,
        "thinking_in_template": "think" in template,
        "license": m.get("general.license"),
        "author": m.get("general.author") or m.get("general.organization"),
        "quantized_by": m.get("general.quantized_by"),
        "base_model": m.get("general.base_model.0.name"),
        "base_model_repo": https_only(m.get("general.base_model.0.repo_url")),
        "repo": https_only(m.get("general.repo_url") or m.get("general.source.url")),
        "meta": {k: v for k, v in m.items() if k != "tokenizer.chat_template"},
    }


def https_only(url):
    """A link from the metadata, only if it's https:// (no javascript: in an href)."""
    return url if isinstance(url, str) and url.lower().startswith("https://") else None


class Models:
    """The .gguf files under the roots. Parsed once per (size, mtime)."""

    def __init__(self, roots):
        self.roots = [Path(r).expanduser() for r in roots]
        self.cache = {}
        self.lock = threading.Lock()
        self.result = None

    def scan(self):
        with self.lock:
            files = {}  # real path -> every path it's seen at (symlinks)
            for root in self.roots:
                for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
                    dirnames[:] = [d for d in dirnames if d not in SKIP_NAMES and not d.startswith(".")]
                    for name in filenames:
                        if name.lower().endswith(".gguf"):
                            p = Path(dirpath) / name
                            try:
                                real = p.resolve(strict=True)
                            except OSError:
                                continue
                            files.setdefault(real, []).append(str(p))
            models = []
            for real, seen in sorted(files.items()):
                st = real.stat()
                key = (str(real), st.st_size, st.st_mtime)
                if key not in self.cache:
                    try:
                        self.cache[key] = summarize(real, read_gguf(real))
                    except Exception as e:  # noqa: BLE001
                        self.cache[key] = {"kind": "broken", "name": real.stem, "error": str(e)}
                models.append({
                    **self.cache[key],
                    "path": str(real),
                    "file": real.name,
                    "links": sorted(p for p in seen if p != str(real)),
                    "size": st.st_size,
                    "mtime": st.st_mtime,
                })
            self.result = {"models": models, "roots": [str(r) for r in self.roots], "scanned": time.time()}
            return self.result


# ---------------------------------------------------------------------------
# Downloads (the "Add model" button)
# ---------------------------------------------------------------------------

SHARD = re.compile(r"^(.*-)(\d{5})-of-(\d{5})(\.gguf)$")
HF_HOSTS = {"huggingface.co", "hf.co"}
HF_TOKEN = Path(os.environ.get("HF_TOKEN_PATH", "~/.cache/huggingface/token")).expanduser()


def gguf_urls(url):
    """The files to download for a .gguf link: [(url, file name)]. A Hugging Face page link
    (/blob/) becomes its download link (/resolve/), and a split model (-00001-of-00003.gguf)
    brings all its parts. Raises ValueError for anything else."""
    u = urlparse(url.strip())
    if u.scheme != "https" or not u.netloc:
        raise ValueError("give an https:// link to a .gguf file")
    path = u.path
    if u.netloc in HF_HOSTS:
        path = path.replace("/blob/", "/resolve/", 1)
    name = urllib.parse.unquote(path.rsplit("/", 1)[-1])
    if not name.lower().endswith(".gguf") or "/" in name or name.startswith("."):
        raise ValueError("the link must end with a .gguf file name")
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


class Downloads:
    """Downloads into one folder, each in a thread. A file is written as <name>.part (a link
    given again resumes it) and renamed when complete, then the models are rescanned."""

    def __init__(self, folder, models):
        self.folder = Path(folder).expanduser()
        self.models = models
        self.items = {}  # id -> state, shown on the page
        self.lock = threading.Lock()
        self.next_id = 1

    def list(self):
        with self.lock:
            return [{k: v for k, v in d.items() if not k.startswith("_")} for d in self.items.values()]

    def add(self, url):
        files = gguf_urls(url)
        self.folder.mkdir(parents=True, exist_ok=True)
        with self.lock:
            busy = {d["file"] for d in self.items.values() if d["state"] in ("waiting", "downloading")}
            todo = [(u, n) for u, n in files if n not in busy and not (self.folder / n).exists()]
            if not todo:
                raise ValueError("already there" if all((self.folder / n).exists() for _, n in files) else "already downloading")
            # A stopped or failed try of these files is replaced by this one
            names = {n for _, n in todo}
            for old in [i for i, d in self.items.items() if names & set(d["files"])]:
                del self.items[old]
            d = {"id": self.next_id, "url": url, "file": todo[0][1], "files": [n for _, n in todo],
                 "folder": str(self.folder), "state": "waiting", "done": 0, "total": None,
                 "speed": 0, "error": None, "started": time.time(), "_cancel": threading.Event()}
            self.items[self.next_id] = d
            self.next_id += 1
        threading.Thread(target=self._run, args=(d, todo), daemon=True).start()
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

    def _run(self, d, todo):
        try:
            sizes = [self._size(u) for u, _ in todo]
            d["total"] = sum(sizes) if None not in sizes else None
            free = shutil.disk_usage(self.folder).free
            if d["total"] and d["total"] - self._partial(todo) > free - (1 << 30):
                raise OSError(f"not enough disk space ({free >> 30} GiB free)")
            d["state"] = "downloading"
            done_before = 0
            for (url, name), size in zip(todo, sizes):
                d["file"] = name
                self._fetch(d, url, name, done_before)
                done_before += (self.folder / name).stat().st_size
            d["state"] = "done"
        except Exception as e:  # noqa: BLE001
            d["state"] = "cancelled" if d["_cancel"].is_set() else "failed"
            if not d["_cancel"].is_set():
                d["error"] = str(e)
        d["speed"] = 0
        self.models.scan()

    def _request(self, url, **headers):
        if urlparse(url).netloc in HF_HOSTS:
            try:
                if token := HF_TOKEN.read_text().strip():
                    headers["Authorization"] = f"Bearer {token}"  # gated models
            except OSError:
                pass
        return urllib.request.Request(url, headers={"User-Agent": "llama-monitor", **headers})

    def _size(self, url):
        req = self._request(url)
        req.method = "HEAD"
        try:
            with OPENER.open(req, timeout=20) as res:
                n = res.headers.get("Content-Length")
                return int(n) if n else None
        except urllib.error.HTTPError as e:
            raise OSError({401: "this model needs a Hugging Face login (gated)",
                           403: "access refused (gated model?)", 404: "no file at this link"}.get(e.code, f"HTTP {e.code}")) from None

    def _partial(self, todo):
        return sum((self.folder / (n + ".part")).stat().st_size for _, n in todo if (self.folder / (n + ".part")).exists())

    def _fetch(self, d, url, name, done_before):
        part = self.folder / (name + ".part")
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
        if open(part, "rb").read(4) != b"GGUF":
            part.unlink()
            raise OSError(f"{name} isn't a GGUF file (an error page?)")
        os.replace(part, self.folder / name)


# ---------------------------------------------------------------------------
# GPU
# ---------------------------------------------------------------------------

def read(path, default=None):
    try:
        return Path(path).read_text().strip()
    except OSError:
        return default


def num(path):
    v = read(path)
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


def gpus():
    out = []
    for card in sorted(Path("/sys/class/drm").glob("card[0-9]*")):
        dev = card / "device"
        if "-" in card.name or not (dev / "mem_info_vram_total").exists():
            continue
        g = {
            "card": card.name,
            "pdev": os.path.basename(os.path.realpath(dev)),
            "vram_total": num(dev / "mem_info_vram_total"),
            "vram_used": num(dev / "mem_info_vram_used"),
            "gtt_total": num(dev / "mem_info_gtt_total"),
            "gtt_used": num(dev / "mem_info_gtt_used"),
            "busy": num(dev / "gpu_busy_percent"),
            "mem_busy": num(dev / "mem_busy_percent"),
            "name": read(dev / "product_name"),
        }
        for hw in (dev / "hwmon").glob("hwmon*"):
            for t in hw.glob("temp*_input"):
                label = read(str(t).replace("_input", "_label")) or t.name
                g.setdefault("temps", {})[label] = num(t) / 1000 if num(t) is not None else None
            power = num(hw / "power1_average") or num(hw / "power1_input")
            if power is not None:
                g["power"] = power / 1e6
                g["power_cap"] = (num(hw / "power1_cap") or 0) / 1e6 or None
            if num(hw / "fan1_input") is not None:
                g["fan_rpm"] = num(hw / "fan1_input")
            for f in hw.glob("freq*_input"):
                label = read(str(f).replace("_input", "_label")) or f.name
                g.setdefault("clocks", {})[label] = num(f) / 1e6 if num(f) is not None else None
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


# ---------------------------------------------------------------------------
# Processes
# ---------------------------------------------------------------------------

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


def unit_of(pid):
    cg = read(f"/proc/{pid}/cgroup") or ""
    last = cg.split("/")[-1]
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
    """pid -> [ports it listens on] (TCP), from /proc/net/tcp* and the pids' socket fds."""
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


def parse_args(argv):
    """llama-server's argv -> {option: value} (flags get True). Short options are renamed."""
    short = {"-m": "--model", "-c": "--ctx-size", "-a": "--alias", "-ngl": "--n-gpu-layers",
             "-fa": "--flash-attn", "-np": "--parallel", "-t": "--threads", "-b": "--batch-size",
             "-ub": "--ubatch-size", "-ctk": "--cache-type-k", "-ctv": "--cache-type-v",
             "-ot": "--override-tensor", "-ncmoe": "--n-cpu-moe", "-mm": "--mmproj"}
    opts, i = {}, 1
    while i < len(argv):
        a = argv[i]
        if a.startswith("-"):
            name = short.get(a, a)
            if "=" in name:
                name, val = name.split("=", 1)
                opts[name.lstrip("-")] = val
            elif i + 1 < len(argv) and not (argv[i + 1].startswith("-") and not argv[i + 1].lstrip("-").replace(".", "").isdigit()):
                opts[name.lstrip("-")] = argv[i + 1]
                i += 1
            else:
                opts[name.lstrip("-")] = True
        i += 1
    return opts


# The router's API key (~/dev/ai/llama-funnel/key.sh, for its public Funnel): without it, a
# router with --api-key-file refuses /models/load and /models/unload. Read on every call, so a
# new key works at once. Servers without a key ignore the header.
API_KEY_FILE = Path(os.environ.get("LLAMA_API_KEY_FILE", "~/dev/ai/llama-funnel/api-key")).expanduser()


def api_key():
    try:
        return API_KEY_FILE.read_text().strip() or None
    except OSError:
        return None


def http_json(port, path, timeout=1.5, body=None):
    headers = {"Content-Type": "application/json"} if body is not None else {}
    if key := api_key():
        headers["Authorization"] = f"Bearer {key}"
    req = urllib.request.Request(f"http://127.0.0.1:{port}{path}",
                                 data=json.dumps(body).encode() if body is not None else None,
                                 headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return json.loads(res.read() or b"null")


def ask(port, path):
    try:
        return http_json(port, path), None
    except urllib.error.HTTPError as e:
        try:
            msg = json.loads(e.read()).get("error", {}).get("message")
        except Exception:  # noqa: BLE001
            msg = None
        return None, msg or f"HTTP {e.code}"
    except Exception as e:  # noqa: BLE001
        return None, str(getattr(e, "reason", e))


def read_preset(path):
    """The router's --models-preset INI: {section: {key: value}}."""
    cp = configparser.ConfigParser(interpolation=None, strict=False)
    try:
        cp.read_string("[__top__]\n" + Path(path).read_text())
    except (OSError, configparser.Error):
        return None
    return {s: dict(cp[s]) for s in cp.sections() if s != "__top__" or cp[s]}


def set_preset_key(path, section, key, value):
    """Sets `key = value` in [section] of a preset INI (value None removes it), keeping every
    other line as it is. A preset in the Nix store is read-only: this raises OSError."""
    path = Path(path)
    if str(path.resolve()).startswith("/nix/store/"):
        raise OSError(30, "read-only (in the Nix store)")
    lines = path.read_text().splitlines()
    header = f"[{section}]"
    start = next((i for i, l in enumerate(lines) if l.strip() == header), None)
    if start is None:
        lines[:0] = [header, ""]
        start = 0
    end = next((i for i in range(start + 1, len(lines)) if lines[i].strip().startswith("[")), len(lines))
    lines[start + 1:end] = [l for l in lines[start + 1:end] if l.split("=", 1)[0].strip() != key]
    if value is not None:
        lines.insert(start + 1, f"{key} = {value}")
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text("\n".join(lines) + "\n")
    os.replace(tmp, path)


def reload_models(port, names, timeout=30):
    """Loads these router models again once the router has stopped them (after a preset change)."""
    deadline = time.time() + timeout
    names = set(names)
    while names and time.time() < deadline:
        try:
            status = {m["id"]: (m.get("status") or {}).get("value") for m in http_json(port, "/models")["data"]}
        except Exception:  # noqa: BLE001
            status = {}
        for name in [n for n in names if status.get(n) == "unloaded"]:
            names.discard(name)
            try:
                http_json(port, "/models/load", timeout=10, body={"model": name})
            except Exception:  # noqa: BLE001
                pass
        time.sleep(0.5)


def llama_units():
    """Every unit file whose ExecStart runs llama-server (running or not)."""
    found = {}
    for d in UNIT_DIRS:
        try:
            entries = list(os.scandir(d))
        except OSError:
            continue
        for e in entries:
            if not e.name.endswith(".service") or e.name in found:
                continue
            text = read(e.path) or ""
            for line in text.splitlines():
                if line.startswith("ExecStart=") and "llama-server" in line:
                    argv = shlex.split(line.split("=", 1)[1].lstrip("@-:+!"))
                    desc = next((l.split("=", 1)[1] for l in text.splitlines() if l.startswith("Description=")), "")
                    found[e.name] = {"unit": e.name, "description": desc, "argv": argv, "file": e.path}
                    break
    if found:
        try:
            res = subprocess.run(["systemctl", "--user", "show", "-p", "Id,ActiveState,SubState,MainPID",
                                  *found], capture_output=True, text=True, timeout=5)
            for block in res.stdout.strip().split("\n\n"):
                props = dict(l.split("=", 1) for l in block.splitlines() if "=" in l)
                if props.get("Id") in found:
                    found[props["Id"]].update(state=props.get("ActiveState"), sub=props.get("SubState"))
        except (OSError, subprocess.SubprocessError):
            pass
    return found


class Live:
    """Processes, servers and GPU, sampled on each request (CPU % from the previous sample)."""

    def __init__(self):
        self.prev = {}  # pid -> (cpu_ticks, time)
        self.lock = threading.Lock()
        self.sample_lock = threading.Lock()
        self.names = lspci_names()
        self.boot = time.time() - float(read("/proc/uptime", "0").split()[0])
        self.pool = ThreadPoolExecutor(8)
        self.last = (0.0, None)  # (monotonic time, sample): shared by every request for 1 s

    def sample(self):
        """The latest sample, at most 1 s old: polling it can't make the server scan /proc
        and ask every llama-server more than once a second."""
        with self.lock:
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

    def server_api(self, s):
        port = s["port"]
        if not port:
            return s
        health, err = ask(port, "/health")
        s["health"] = (health or {}).get("status") if health else None
        s["api_error"] = err
        props, perr = ask(port, "/props")
        if props:
            s["role"] = props.get("role") or "server"
            s["props"] = {
                "n_ctx": (props.get("default_generation_settings") or {}).get("n_ctx"),
                "total_slots": props.get("total_slots"),
                "model_alias": props.get("model_alias"),
                "model_path": props.get("model_path"),
                "model_ftype": props.get("model_ftype"),
                "build": props.get("build_info"),
                "is_sleeping": props.get("is_sleeping"),
                "modalities": props.get("modalities"),
                "template_caps": props.get("chat_template_caps"),
                "max_instances": props.get("max_instances"),
                "autoload": props.get("models_autoload"),
            }
            sampling = ((props.get("default_generation_settings") or {}).get("params") or {})
            s["sampling"] = {k: sampling.get(k) for k in ("temperature", "top_k", "top_p", "min_p", "repeat_penalty",
                                                          "presence_penalty", "dry_multiplier", "xtc_probability")
                             if k in sampling}
        elif not err:
            s["api_error"] = perr
        if s.get("role") == "router":
            models, merr = ask(port, "/v1/models")
            s["router_models"] = [{
                "id": m.get("id"),
                "status": (m.get("status") or {}).get("value"),
                "failed": (m.get("status") or {}).get("failed"),
                "args": (m.get("status") or {}).get("args"),
            } for m in (models or {}).get("data", [])]
            if merr:
                s["api_error"] = merr
        elif props and not props.get("is_sleeping") and str(s["args"].get("sleep-idle-seconds", "-1")) in ("-1", "0"):
            # /slots goes through the server's task queue, which counts as activity: it would keep
            # a server with --sleep-idle-seconds awake forever. Only asked when it can't sleep.
            slots, _ = ask(port, "/slots")
            if isinstance(slots, list):
                s["slots"] = [{
                    "id": sl.get("id"),
                    "busy": sl.get("is_processing"),
                    "n_ctx": sl.get("n_ctx"),
                    "prompt_tokens": sl.get("n_prompt_tokens"),
                    "decoded": (sl.get("next_token") or [{}])[0].get("n_decoded")
                    if isinstance(sl.get("next_token"), list) else (sl.get("next_token") or {}).get("n_decoded"),
                } for sl in slots]
        return s

    def _sample(self):
        with self.sample_lock:
            gpu = gpus()
            for g in gpu:
                g["name"] = g.get("name") or self.names.get(g["pdev"])
            clients = gpu_clients()
            now = time.time()

            servers = []
            for entry in os.scandir("/proc"):
                if not entry.name.isdigit():
                    continue
                argv = cmdline(entry.name)
                if not argv or os.path.basename(argv[0]) != "llama-server":
                    continue
                pid = int(entry.name)
                st = proc_stat(pid)
                if not st:
                    continue
                servers.append({
                    "pid": pid, "ppid": st["ppid"], "argv": argv, "args": parse_args(argv),
                    "unit": unit_of(pid), "rss": st["rss"],
                    "cpu": self.cpu_percent(pid, st["cpu_ticks"]),
                    "started": self.boot + st["start_ticks"] / TICKS,
                    "vram": clients.get(pid, {}).get("vram", 0), "gtt": clients.get(pid, {}).get("gtt", 0),
                })
            ports = listening_ports([s["pid"] for s in servers])
            pids = {s["pid"] for s in servers}
            for s in servers:
                s["ports"] = ports.get(s["pid"], [])
                s["port"] = s["ports"][0] if s["ports"] else None
                s["parent"] = s["ppid"] if s["ppid"] in pids else None
                preset = s["args"].get("models-preset")
                if isinstance(preset, str):
                    s["preset"] = read_preset(preset)
            servers = list(self.pool.map(self.server_api, servers))
            for pid in list(self.prev):
                if not Path(f"/proc/{pid}").exists():
                    del self.prev[pid]

            # Every GPU user, biggest first (llama-servers marked)
            gpu_procs = []
            for pid, c in sorted(clients.items(), key=lambda kv: -kv[1]["vram"]):
                if c["vram"] < 1 << 20 and pid not in pids:
                    continue
                argv = cmdline(pid)
                gpu_procs.append({"pid": pid, "name": proc_name(pid, argv), "cmd": " ".join(argv)[:200], "vram": c["vram"],
                                  "gtt": c["gtt"], "pdev": c["pdev"], "llama": pid in pids, "unit": unit_of(pid)})

            mem = {}
            for line in (read("/proc/meminfo") or "").splitlines():
                k, _, v = line.partition(":")
                mem[k] = int(v.split()[0]) * 1024
            units = llama_units()
            return {
                "time": now,
                "home": str(HOME),
                "gpus": gpu,
                "gpu_procs": gpu_procs,
                "servers": servers,
                "units": sorted(units.values(), key=lambda u: u["unit"]),
                "ram": {"total": mem.get("MemTotal"), "available": mem.get("MemAvailable"),
                        "swap_total": mem.get("SwapTotal"), "swap_free": mem.get("SwapFree")},
                "load": (read("/proc/loadavg") or "").split()[:3],
                "cpus": os.cpu_count(),
            }


# ---------------------------------------------------------------------------
# HTTP
# ---------------------------------------------------------------------------

# Who may do what. A request straight to 127.0.0.1:8480 comes from this PC: everything. One
# through the websites hub (nginx always sets X-Forwarded-Proto) is from anyone on the internet
# once the site is public, so the hub says who it is (GET /api/me with its hub_session cookie):
#   "private"            sees everything (paths, command lines, downloads)
#   "private" + "start"  may also act: load / unload, fit-target, Add model, Rescan
# Everyone else gets a read-only page without the private details. The hub not answering = nobody.
HUB_ME = os.environ.get("LLAMA_MONITOR_HUB_ME", "http://127.0.0.1:7420/api/me")
NOBODY = {"full": False, "act": False, "login": None}
FULL = {"full": True, "act": True, "login": None}
_viewers = {}  # Cookie header -> (time, access): /api/live is polled every 2 s
_viewers_lock = threading.Lock()


def hub_access(cookie):
    if not cookie:
        return NOBODY
    with _viewers_lock:
        hit = _viewers.get(cookie)
        if hit and time.monotonic() - hit[0] < 10:
            return hit[1]
    try:
        req = urllib.request.Request(HUB_ME, headers={"Cookie": cookie})
        with urllib.request.urlopen(req, timeout=3) as res:
            me = json.loads(res.read())
        perms = set(me.get("perms") or [])
        access = {"full": "private" in perms, "act": {"private", "start"} <= perms, "login": me.get("login")}
    except Exception:  # noqa: BLE001
        return NOBODY  # not cached: the next request asks again
    with _viewers_lock:
        if len(_viewers) > 1000:
            _viewers.clear()
        _viewers[cookie] = (time.monotonic(), access)
    return access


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


SECRET_ARGS = {"api-key", "api-key-file", "hf-token", "ssl-key-file", "ssl-cert-file"}


def public_live(data):
    """/api/live as a visitor sees it: no other apps' command lines, unit files, download links
    or key file paths, and ~ instead of the home folder."""
    def server(s):
        s = {k: v for k, v in s.items() if k != "argv"}
        s["args"] = {k: v for k, v in s["args"].items() if k not in SECRET_ARGS}
        s["argv"] = ["llama-server", *(f"--{k}" if v is True else f"--{k} {v}" for k, v in s["args"].items())]
        return s
    return redact({
        **data,
        "home": "~",
        "servers": [server(s) for s in data["servers"]],
        "gpu_procs": [{k: v for k, v in p.items() if k not in ("cmd", "unit")} for p in data["gpu_procs"]],
        "units": [{"unit": u["unit"], "description": u["description"], "state": u.get("state"),
                   "sub": u.get("sub"), "argv": [a for a in u["argv"] if "api-key" not in a and "token" not in a]}
                  for u in data["units"]],
        "downloads": [],
        "download_folder": None,
    })


class Handler(SimpleHTTPRequestHandler):
    models: Models
    live: Live
    downloads: "Downloads"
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
        if not any(self.headers.get(h) for h in ("X-Forwarded-Proto", "X-Forwarded-Host", "X-Forwarded-For")):
            return FULL  # straight from this PC
        return hub_access(self.headers.get("Cookie"))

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
        super().end_headers()

    def do_GET(self):
        if not self._host_ok():
            return self._json({"error": "bad host"}, 403)
        url = urlparse(self.path)
        if url.path.startswith("/api/"):
            access = self._access()
            you = {"access": {"full": access["full"], "act": access["act"]}}
        if url.path == "/api/live":
            data = {**self.live.sample(), "downloads": self.downloads.list(),
                    "download_folder": str(self.downloads.folder)}
            return self._json({**(data if access["full"] else public_live(data)), **you})
        if url.path == "/api/models":
            # A rescan reads every folder under the roots: only for the ones who may act
            refresh = "refresh=1" in url.query and access["act"]
            data = self.models.result if (self.models.result and not refresh) else self.models.scan()
            return self._json({**(data if access["full"] else redact(data)), **you})
        return super().do_GET()

    def do_POST(self):
        if not self._host_ok():
            return self._json({"error": "bad host"}, 403)
        if not self._access()["act"]:
            return self._json({"error": "read-only: sign in on the hub (with the start permission) to do this"}, 403)
        origin = self.headers.get("Origin")
        # Through the websites hub (nginx at <hub>/llama-monitor/): the page's address is in X-Forwarded-Host
        if origin and urlparse(origin).netloc not in {self.headers.get("Host"), self.headers.get("X-Forwarded-Host")}:
            return self._json({"error": "bad origin"}, 403)
        if self.headers.get("Content-Type") != "application/json":
            return self._json({"error": "json only"}, 415)
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        except ValueError:
            return self._json({"error": "bad json"}, 400)

        # Load / unload a model of a router (only a llama-server router this page found)
        if self.path == "/api/router":
            action, port, model = body.get("action"), body.get("port"), body.get("model")
            if action not in ("load", "unload") or not isinstance(model, str):
                return self._json({"error": "bad request"}, 400)
            routers = {s["port"] for s in self.live.sample()["servers"] if s.get("role") == "router"}
            if port not in routers:
                return self._json({"error": "no router on that port"}, 404)
            try:
                res = http_json(port, f"/models/{action}", timeout=10, body={"model": model})
            except urllib.error.HTTPError as e:
                try:
                    msg = json.loads(e.read()).get("error", {}).get("message")
                except Exception:  # noqa: BLE001
                    msg = None
                return self._json({"error": msg or f"HTTP {e.code}"}, 502)
            except Exception as e:  # noqa: BLE001
                return self._json({"error": str(e)}, 502)
            return self._json({"ok": True, "result": res})

        # Set (or reset to llama.cpp's default) a router's --fit-target, in the [*] section of its
        # preset file, then make it re-read the file. The router unloads the models whose settings
        # changed: the ones that were loaded are loaded again with the new value.
        if self.path == "/api/router/fit-target":
            port, mib = body.get("port"), body.get("mib")
            if mib is not None and (not isinstance(mib, int) or isinstance(mib, bool) or not 0 <= mib <= 1 << 20):
                return self._json({"error": "fit-target is a number of MiB"}, 400)
            router = next((s for s in self.live.sample()["servers"]
                           if s.get("role") == "router" and s["port"] == port), None)
            if not router:
                return self._json({"error": "no router on that port"}, 404)
            preset = router["args"].get("models-preset")
            if not isinstance(preset, str):
                return self._json({"error": "this router has no --models-preset file"}, 400)
            try:
                set_preset_key(preset, "*", "fit-target", None if mib is None else str(mib))
            except OSError as e:
                return self._json({"error": f"can't write {preset}: {e.strerror}"}, 500)
            loaded = [m["id"] for m in router.get("router_models") or [] if m.get("status") in ("loaded", "loading")]
            try:
                http_json(port, "/models?reload=1", timeout=10)
            except Exception as e:  # noqa: BLE001
                return self._json({"error": f"saved, but the router didn't reload: {e}"}, 502)
            if loaded:
                threading.Thread(target=reload_models, args=(port, loaded), daemon=True).start()
            return self._json({"ok": True, "reloaded": loaded})

        # Add model: download a .gguf link (with its other parts), or cancel / clear one
        if self.path == "/api/download":
            if isinstance(body.get("cancel"), int):
                return self._json({"ok": self.downloads.cancel(body["cancel"])})
            if not isinstance(body.get("url"), str):
                return self._json({"error": "bad request"}, 400)
            try:
                return self._json({"ok": True, "id": self.downloads.add(body["url"])})
            except (ValueError, OSError) as e:
                return self._json({"error": str(e)}, 400)
        return self._json({"error": "not found"}, 404)


def main():
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--port", type=int, default=8480)
    p.add_argument("--models", action="append", help="folder with .gguf files (repeatable, default: ~/dev/ai)")
    p.add_argument("--download-to", default=str(HOME / "dev/ai/llama/models"),
                   help="where Add model downloads (default: ~/dev/ai/llama/models)")
    args = p.parse_args()

    Handler.models = Models(args.models or [str(HOME / "dev/ai")])
    Handler.downloads = Downloads(args.download_to, Handler.models)
    Handler.live = Live()
    Handler.port = args.port
    threading.Thread(target=Handler.models.scan, daemon=True).start()  # warm the cache
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"llama-monitor on http://localhost:{args.port}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
