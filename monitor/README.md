# Models monitor

A local page for my AI models (part of [hearth-inference](../README.md)): what holds the GPU right
now, what waits for it, and every model file on disk. The models are run by
[llama-swap](https://github.com/mostlygeek/llama-swap), one at a time (text models on `llama-server`, image models on `sd-server` from stable-diffusion.cpp), so
two apps can't fill the VRAM at once.

- Run `./run.sh` (or **▶ Start** on its card in [Alex's portal](https://github.com/Dralexgon/portal)),
  then open <http://localhost:8480>. Python standard library only, no build step. Live data
  refreshes every 2 s (**Live** pauses it, and it stops while the tab is hidden).
  `--port` changes the port, `--swap` (or `$LLAMA_SWAP_URL`) llama-swap's address (default
  `http://127.0.0.1:8094`).
- **The page**: the GPU bay on top, then three tabs (**Models**, **Files**, **Processes**, also as
  `#models`, `#files`, `#processes` in the address) with **Requests** beside them. A click on a
  model, a file or a request opens its details in a drawer on the right.
- **The GPU bay**: what holds the GPU, in big type (the loaded model, answering who, when it will
  unload on its own: `ttl` in llama-swap's config, 10 min), with **Unload**. Under it the VRAM
  gauge, split by who holds it (from each process's DRM fdinfo): the text model in violet, the
  image model in blue, servers outside llama-swap in amber, the desktop in teal, the driver
  hatched; a GiB scale, and the dashed line past which Hyprland crashes (~15.4 GB). Then the
  requests running or waiting for the GPU, which app sent them (from the User-Agent) and
  **Cancel**. Last, GPU busy, temperature, power, shared memory and RAM (amdgpu sysfs), each with
  a sparkline of the last 5 minutes the page was open.
- **Models**: every model in llama-swap's config (the Nix-made base and `config/models.yaml`,
  macros expanded), grouped text / image, with **Load** / **Unload**. Each row has a bar of its
  size (on disk, or in VRAM when loaded) on the same scale as the gauge, so what fits shows at a
  glance. Its drawer has the state, the files, the command line and the log. An entry whose
  file isn't on disk any more is tagged **file missing** (entries are never removed on their own).
- **Requests**: every request llama-swap answered, kept in SQLite
  (`~/.local/share/models-monitor/requests.db`, `--db` or `$MODELS_MONITOR_DB` to move it;
  `history.py`), so the list survives llama-swap restarts. On each of llama-swap's activity events
  the monitor saves the request: model, status, tokens (in, cached, out, drafted), speeds,
  duration, who sent it (the app, from the User-Agent: Open WebUI is the `aiohttp` one), and
  llama-swap's capture: the request and response headers and bodies (its `Authorization` is
  already hidden). A capture too big for llama-swap's capture buffer (5 MB by default, so big
  pictures) is saved without it. Click a request to see all of it in the drawer (signed-in only).
- **Files**: every `.gguf` under `~/dev/ai`, and the image models in
  `image-models/` (checkpoints, diffusion models, text encoders, VAEs, LoRAs, upscalers).
  GGUF headers give parameters, quant, context, layers, chat template and all the metadata;
  safetensors headers give the size, dtype and model family (SDXL, FLUX, Z-Image, Chroma), and for
  a LoRA what it was trained on. **Used by** shows which llama-swap model or running server uses it.
- **Add model**: paste a Hugging Face link to a `.gguf` or `.safetensors` file and pick what it is.
  A text model goes to `models/`, an image file to its folder in `image-models/` (a LoRA to
  `loras/`, imagegen lists it straight away). A text model or an SDXL checkpoint is also added to
  llama-swap (**Add it to llama-swap**, ticked by default): a new entry at the end of
  `config/models.yaml` with the shared flags, checked with `llama-swap -validate` before it's
  written, and llama-swap reloads it by itself. Other image files (diffusion models, encoders,
  VAEs) need a hand-written line there. A file put in those folders another way is added the
  same way by the `models-autoadd` service (`models_yaml.py`, shared with this page). Progress, speed
  and time left are shown. A split model (`-00001-of-00003.gguf`) brings all its parts. The file is
  written as `.part` until complete: **Stop** keeps it, and the same link given again resumes it.
  It checks the disk space first, and sends `~/.cache/huggingface/token` to Hugging Face when there
  is one (gated models), never to another host after a redirect.
- **Processes**: any `llama-server` / `sd-server` started without it, and every process
  using the GPU.
- llama-swap has an API key (its public Funnel: `~/dev/ai/llama-funnel`): the monitor sends the one
  in `~/dev/ai/llama-funnel/api-key` (or `$LLAMA_API_KEY_FILE`) when it exists.
- The only things it changes are llama-swap's load / unload / cancel, the files it downloads and
  the entries it adds to `config/models.yaml`.
  It only listens on `127.0.0.1` and checks the `Host` header (DNS rebinding); POSTs check the
  `Origin`.
- **Who can do what.** Straight on `127.0.0.1:8480` (this PC): everything. Through the portal
  (nginx adds `X-Forwarded-Proto`), the portal says who is looking (its `/api/me`, with the
  `hub_session` cookie only, the address's other cookies stay here; `$MODELS_MONITOR_HUB_ME` to
  change it). The portal not answering counts as signed out.
  - **Signed out**: nothing. Every `/api/` answer is a 401 and the page goes to the portal's
    sign-in, which sends back here (the site can be public on the portal: the monitor asks for
    the account itself).
  - **Any account** (anyone can make one, without permissions): a read-only page. No buttons,
    every POST refused, no logs, request contents, downloads or other apps' units, secrets hidden
    in command lines, `~` instead of the home folder, the desktop's apps as one "Desktop and apps"
    total, and only known app names in **Who** (never an IP or a raw User-Agent: "another app").
  - `private`: sees everything; `private` + `start`: may also load, unload, cancel, add models
    and rescan.
  - Top right, the portal's round avatar and account menu (what the account may do here, the
    theme, **Sign out**).
- **Who looked.** The journal has one line per account and IP every 30 min while it watches the
  page, every action, and every refused one (`REFUSED …`): `journalctl --user -u hub-models-monitor`.
  An account you don't know there: remove it in the portal's **Manage accounts**.
- Model metadata is escaped everywhere (a file's header could hold HTML, and the page shares the
  portal's address, so a script injected here could use the portal as me), and links from it are
  `https://` only. Every answer also carries a Content-Security-Policy that runs only the page's
  own script files (no inline script: the theme is set by `theme.js`), plus `nosniff`.

Made by Dralexgon.
