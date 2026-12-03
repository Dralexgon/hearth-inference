# llama-monitor

A local page to watch my llama.cpp setup: every GGUF model I have, how it's set up, which ones
are in VRAM right now, and the state of the GPU.

- Run `./run.sh` (or **▶ Start** on its card in [Alex's portal](https://github.com/Dralexgon/my-websites)), then open
  <http://localhost:8480>. Python standard library only, no build step. Live data refreshes every
  2 s (**Live** pauses it, and it stops while the tab is hidden).
- **Tiles + VRAM bar**: VRAM used / free, GPU busy, temperature, power, GTT, RAM, from the amdgpu
  sysfs. The bar splits the VRAM per process (from each process's DRM fdinfo): llama-servers in
  violet / pink, desktop apps in blue / teal, and the rest (driver, other users' processes) hatched.
  The red line is the highest `--fit-target`: what llama.cpp keeps free for the desktop. Sparklines
  show the last 5 minutes.
- **Servers**: every running `llama-server` process (found in `/proc`, with its port, unit, VRAM,
  RAM, CPU and arguments) and its API: `/props` (context, slots, quant, chat template caps, default
  sampling), and for a router (`--models-preset`, like `llama-router` on 8094) its models, with
  **Load** / **Unload** buttons and its `[*]` preset. **VRAM left free** sets the router's `--fit-target` in
  the `[*]` of its preset file (or removes it: llama.cpp's default, 1024 MiB), makes it re-read the
  file and loads the model that was loaded again. A preset in the Nix store is read-only: my
  `llama-router` unit copies it to `~/.local/state/llama-router/models.ini` and keeps the value. A router's model processes are shown under it.
  `llama-server` units that aren't running (`~/.config/systemd/user`, `/etc/systemd/user`, and the
  ones Fireside / Nova write in `/run/user/<uid>/systemd`) are listed as stopped.
  - `/slots` isn't asked of servers with `--sleep-idle-seconds`: it counts as activity and would
    keep the model from ever sleeping.
- **Models**: every `.gguf` under `~/dev/ai` (symlinks merged with their file), grouped by folder,
  read from the GGUF header: parameters, quant and bits per weight, trained context, layers, heads,
  experts, vocabulary, licence, base model, weights by tensor type, chat template, all metadata.
  **Used by** shows which server runs it, which router preset offers it (with the settings it gets),
  and which unit uses it. Other folders: `./run.sh --models ~/a --models /b`. Change the port with `--port`.
- **Add model**: paste a `.gguf` link (a Hugging Face file page or download link) and it downloads into
  `~/dev/ai/llama/models` (`--download-to` to change it), with progress, speed and time left, then
  rescans. A split model (`-00001-of-00003.gguf`) brings all its parts. The file is written as
  `.part` until complete: **Stop** keeps it, and the same link given again resumes it. It checks the
  disk space first, and sends `~/.cache/huggingface/token` to Hugging Face when there is one (gated models).
- The router has an API key (its public Funnel: `~/dev/ai/llama-funnel`): the monitor sends the
  one in `~/dev/ai/llama-funnel/api-key` (or `$LLAMA_API_KEY_FILE`) when it exists.
- The only things it writes are the router's load / unload, the `fit-target` in its preset, and
  the models it downloads. It only listens on `127.0.0.1` and checks
  the `Host` header (DNS rebinding); POSTs check the `Origin`.
- **Who can do what.** Straight on `127.0.0.1:8480` (this PC): everything. Through the websites hub
  (nginx adds `X-Forwarded-Proto`), the hub says who is looking (its `/api/me`, with the
  `hub_session` cookie; `$LLAMA_MONITOR_HUB_ME` to change it): `private` sees everything,
  `private` + `start` may also load / unload, set the fit-target, add models and rescan. Everyone
  else (the site made public on the hub) gets a read-only page: no buttons, every POST refused, no
  other apps' command lines, unit files, downloads or key file paths, and `~` instead of the home
  folder. The hub not answering counts as nobody.
- GGUF metadata is only shown as numbers where numbers belong, and escaped everywhere: a file's
  header could hold HTML, and the page shares the hub's address. Links from it are `https://` only.
  The Hugging Face token isn't sent on when a download redirects to another host.

Made by Dralexgon.
