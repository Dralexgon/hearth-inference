# llama-monitor

A local page to watch my llama.cpp setup: every GGUF model I have, how it's set up, which ones
are in VRAM right now, and the state of the GPU.

- Run `./run.sh` (or **▶ Start** on its card in [my-websites](https://github.com/Dralexgon/my-websites)), then open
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
  **Load** / **Unload** buttons and its `[*]` preset. A router's model processes are shown under it.
  `llama-server` units that aren't running (`~/.config/systemd/user`, `/etc/systemd/user`, and the
  ones Fireside / Nova write in `/run/user/<uid>/systemd`) are listed as stopped.
  - `/slots` isn't asked of servers with `--sleep-idle-seconds`: it counts as activity and would
    keep the model from ever sleeping.
- **Models**: every `.gguf` under `~/dev/ai` (symlinks merged with their file), grouped by folder,
  read from the GGUF header: parameters, quant and bits per weight, trained context, layers, heads,
  experts, vocabulary, licence, base model, weights by tensor type, chat template, all metadata.
  **Used by** shows which server runs it, which router preset offers it (with the settings it gets),
  and which unit uses it. Other folders: `./run.sh --models ~/a --models /b`. Change the port with `--port`.
- The only thing it writes is the router's load / unload. It only listens on `127.0.0.1` and checks
  the `Host` header (DNS rebinding); POSTs check the `Origin`. On the hub it's a private site.

Made by Dralexgon.
