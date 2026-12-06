# hearth-inference

Everything that runs AI models on my PC, in one place: the weights, the server that loads them
and the page that watches it. It's the hearth the apps (Fireside, Nova, imagegen, opencode, Open
WebUI, the Funnel) gather around: they only talk to it over HTTP.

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

- **Drop the file in**: a text `.gguf` in `models/` or an SDXL checkpoint in
  `image-models/checkpoints/` gets a default entry at the end of `config/models.yaml` on its own
  (the `models-autoadd` user service, watching those folders; `monitor/models_yaml.py --dry-run`
  shows what it would add). Each new list is checked with `llama-swap -validate` first. Tune the
  entry in place afterwards (`--ctx-size`, `--mmproj`...). Entries are never removed: delete one
  by hand, and add `# ignore: <file name>` to `models.yaml` if the file stays, or it comes back.
- **Add model** in the monitor: downloads the file (same entry when done).
- By hand: anything made of several files (the image models: diffusion model + text encoder +
  VAE) gets its entry written in `config/models.yaml`. It's live as soon as the file is saved;
  commit when it's good.
- A rebuild (`nix flake update hearth-inference --flake ~/dotfiles`, then rebuild the dotfiles) is
  only for `module.nix`: the binaries, the macros, the service.

Get GGUFs from Hugging Face: a blob copied out of Ollama's store can fail in llama.cpp.

Made by Dralexgon.
