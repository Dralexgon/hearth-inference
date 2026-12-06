# alex-inference

Everything that runs AI models on my PC, in one place: the weights and the server that loads
them. Apps (Fireside, Nova, imagegen, opencode, Open WebUI, the Funnel) only talk to it over HTTP.

- **llama-swap** on `127.0.0.1:8094` (OpenAI-compatible API, web UI at `/ui/`): every model behind
  one port, one model in the VRAM at a time, unloaded after 10 min idle. Text models run on
  llama.cpp's `llama-server`, image models on stable-diffusion.cpp's `sd-server`, both on ROCm.
- `module.nix`: the NixOS module (packages + the `llama-swap` user service). The dotfiles'
  `nixos/modules/llm.nix` imports it through the `alex-inference` flake input (`git+file`, so only
  committed files count).
- `models.nix`: the model list: id, file and flags. Text models keep 4 GiB of VRAM free
  (`--fit-target 4096`): above ~15.4 GB used, Hyprland crashes.
- `models/`: the `.gguf` text models. `image-models/`: image models, one folder per kind
  (`checkpoints`, `diffusion_models`, `text_encoders`, `vae`, `loras`, `upscale_models`). Not in
  git. models-monitor's **Add model** downloads here.
- The API key is `~/dev/ai/llama-funnel/api-key` (made by its `key.sh`); without it llama-swap is
  open, on 127.0.0.1 only.

## Add or change a model

1. Put the file in `models/` (or `image-models/<kind>/`), or use **Add model** in models-monitor.
2. Add it to `models.nix`, then commit.
3. `nix flake update alex-inference --flake ~/dotfiles`, then rebuild the dotfiles.

Get GGUFs from Hugging Face: a blob copied out of Ollama's store can fail in llama.cpp.

Made by Dralexgon.
