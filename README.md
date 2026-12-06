# hearth-inference

The hearth the apps (Fireside, Nova, imagegen...) gather around: everything that runs AI models on my PC, in one place: the weights, the server that loads them
and the page that watches it. Apps (Fireside, Nova, imagegen, opencode, Open WebUI, the Funnel)
only talk to it over HTTP.

- **llama-swap** on `127.0.0.1:8094` (OpenAI-compatible API, web UI at `/ui/`): every model behind
  one port, one model in the VRAM at a time, unloaded after 10 min idle. Text models run on
  llama.cpp's `llama-server`, image models on stable-diffusion.cpp's `sd-server`, both on ROCm.
- `module.nix`: the NixOS module (packages + the `llama-swap` user service, and the macros the
  model list uses: `${llm}`, `${sd}`, `${zimage}`, `${models}`, `${images}`, with the Nix store
  paths). The dotfiles' `nixos/modules/llm.nix` imports it through the `hearth-inference` flake
  input (`git+file`, so only committed files count).
- `config/models.yaml`: the model list: id, file and flags. llama-swap reads it live from this
  checkout (`-config-dir` + `-watch-config`): saving it reloads the list, no rebuild. A broken
  edit is refused (logged in `journalctl --user -u llama-swap`) and the last good list stays; only
  a broken file at llama-swap's start stops it. Text models keep 4 GiB of VRAM free
  (`--fit-target 4096`): above ~15.4 GB used, Hyprland crashes.
- `monitor/`: [Models monitor](monitor/README.md), the page for all of this (VRAM, what's loaded,
  requests, every model file, **Add model**). It was its own repo (models-monitor) until
  2026-12-07; its history is kept here.
- `models/`: the `.gguf` text models. `image-models/`: image models, one folder per kind
  (`checkpoints`, `diffusion_models`, `text_encoders`, `vae`, `loras`, `upscale_models`). Not in
  git. The monitor's **Add model** downloads here.
- The API key is `~/dev/ai/llama-funnel/api-key` (made by its `key.sh`); without it llama-swap is
  open, on 127.0.0.1 only.

## Add or change a model

- **Add model** in the monitor: downloads the file and, for a text model or an SDXL checkpoint,
  adds its entry to `config/models.yaml` (checked with `llama-swap -validate` first). Tune its
  flags there afterwards (`--ctx-size`...).
- By hand: put the file in `models/` (or `image-models/<kind>/`) and add its entry to
  `config/models.yaml`. It's live as soon as the file is saved; commit when it's good.
- A rebuild (`nix flake update hearth-inference --flake ~/dotfiles`, then rebuild the dotfiles) is
  only for `module.nix`: the binaries, the macros, the service.

Get GGUFs from Hugging Face: a blob copied out of Ollama's store can fail in llama.cpp.

Made by Dralexgon.
