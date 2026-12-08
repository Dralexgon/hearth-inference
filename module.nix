# hearth-inference: local inference for the whole PC: llama-swap on 127.0.0.1:8094, text models on llama.cpp's
# llama-server (ROCm), image models on stable-diffusion.cpp's sd-server (ROCm). Imported by the
# dotfiles' nixos/modules/llm.nix through the `hearth-inference` flake input. The model list is
# config/models.yaml, read live from the checkout.
{ lib, pkgs, username, ... }:

let
  home = "/home/${username}";
  # The live checkout, not the store copy: the weights aren't in git.
  root = "${home}/dev/ai/hearth-inference";
  models = "${root}/models";
  # Image models, one folder per kind (checkpoints/, diffusion_models/, text_encoders/, vae/, loras/, upscale_models/)
  images = "${root}/image-models";
  # Written by ~/dev/ai/llama-funnel/key.sh (the public Funnel, llm-funnel.nix in the dotfiles)
  keyFile = "${home}/dev/ai/llama-funnel/api-key";

  # sd-cli / sd-server on ROCm, built for the RX 9070 XT only (faster to build). Not Vulkan:
  # Chroma lost the Vulkan device and reset the GPU; on ROCm it runs fine (tested 2026-12-03).
  stable-diffusion = pkgs.stable-diffusion-cpp.override {
    rocmSupport = true;
    rocmGpuTargets = [ "gfx1201" ];
  };

  # llama-server on ROCm, built for the RX 9070 XT only, at v1.1.1: Qwen 4 (qwen4exp arch, its chat
  # template and tool-call parser, ggml-org/llama.cpp#33626) needs it, nixpkgs is still on v1.1.0.
  # Drop the overrideAttrs once nixpkgs has >= 1.1.1.
  llama-cpp = (pkgs.llama-cpp.override { rocmSupport = true; rocmGpuTargets = [ "gfx1201" ]; }).overrideAttrs (old: {
    version = "1.1.1";
    src = pkgs.fetchFromGitHub {
      owner = "ggml-org";
      repo = "llama.cpp";
      tag = "v1.1.1";
      hash = "sha256-TbaztJwADE4M3BsdAQ/tz44UuzHWDRU6uWZWInzjgLw=";
    };
    npmDepsHash = "sha256-QtlMC9hCg/FG6oy5r5vwZKudJuLi1VoBuWnwHT86uEI=";
    # Informational only (--version, /props): b12977 is v1.1.1's commit 1579b02
    cmakeFlags = map (lib.replaceStrings [ "=12359" "=b1b770d" ] [ "=12977" "=1579b02" ]) old.cmakeFlags;
    preBuild = lib.replaceStrings [ "LLAMA_BUILD_NUMBER=12359" ] [ "LLAMA_BUILD_NUMBER=12977" ] (old.preBuild or "");
  });

  # Macros for config/models.yaml, the model list llama-swap reads live from the checkout (so
  # adding a model needs no rebuild). Nix fills in the store paths; models.yaml lists the models.
  macros = {
    # A chat model (opencode's "llama" provider, Fireside, Nova, Open WebUI). --fit sizes the
    # context and the GPU layers to the free VRAM and keeps 4 GiB of it free: at ~15.4 GB used,
    # Hyprland crashed (amdgpu "Not enough memory for command submission").
    llm = "${llama-cpp}/bin/llama-server --host 127.0.0.1 --port \${PORT}"
      + " --fit on --fit-target 4096 --flash-attn on --cache-type-k q8_0 --cache-type-v q8_0 --jinja --no-webui";
    # An image model: one sd-server per model (it preloads the model given on its command line).
    # The flags after the model files are its defaults when a request leaves them out.
    sd = "${stable-diffusion}/bin/sd-server --listen-ip 127.0.0.1 --listen-port \${PORT}"
      + " --vae-tiling --lora-model-dir ${images}/loras";
    zimage = "--diffusion-model ${images}/diffusion_models/z-image-turbo-Q5_K_M.gguf"
      + " --vae ${images}/vae/ae.safetensors --steps 8 --cfg-scale 1";
    inherit models images;
  };

  # llama-swap: every local model behind one port. A request names its model; llama-swap starts
  # it and stops whatever else is loaded first (no groups = one model in the VRAM at a time), so
  # apps never load two models over each other. A request still running (a picture being drawn,
  # an answer being written) is never cut: the next swap waits for it. Idle models unload after
  # 10 minutes. Its web UI (models, logs, activity) is http://127.0.0.1:8094/ui/.
  swapSettings = withKey: {
    healthCheckTimeout = 300; # Gemma 26B with --fit takes a while
    globalTTL = 600;
    logToStdout = "proxy";
    startPort = 10001;
    apiKeys = lib.optional withKey "\${env.LLAMA_SWAP_API_KEY}";
    inherit macros;
  };
  # The base config (settings and macros, no models), checked with `llama-swap -validate` at build
  # time. The models come from config/ at run time (-config-dir), reloaded on change (-watch-config).
  swapConfig = withKey:
    pkgs.runCommandLocal "llama-swap${lib.optionalString withKey "-key"}.yaml" {
      file = (pkgs.formats.yaml { }).generate "llama-swap.yaml" (swapSettings withKey);
      nativeBuildInputs = [ pkgs.llama-swap ];
      LLAMA_SWAP_API_KEY = "validate-only";
    } ''
      llama-swap -validate -config $file
      cp $file $out
    '';
in
{
  environment.systemPackages = [
    llama-cpp # llama-server, llama-cli... (GPU through ROCm)
    pkgs.llama-swap
    stable-diffusion # sd-cli, sd-server
  ];

  # llama-swap on port 8094 (opencode, imagegen, Fireside, Nova, Open WebUI, the Funnel). It
  # alone uses no VRAM. A user service, not the NixOS module's system one: that one can't read
  # the home folder.
  systemd.user.services.llama-swap = {
    description = "llama-swap (local models on demand, one at a time)";
    wantedBy = [ "default.target" ];
    # At boot the port can be unbindable for a few seconds: keep retrying instead of
    # hitting the start limit (5 tries in 2 s) and leaving the Funnel on a 502.
    unitConfig.StartLimitIntervalSec = 0;
    serviceConfig = {
      RestartSec = "5s";
      # With a key from ~/dev/ai/llama-funnel/key.sh, every request needs it, opencode's and
      # imagegen's included. Without one it stays open, on 127.0.0.1 only.
      ExecStart = pkgs.writeShellScript "llama-swap" ''
        config=${swapConfig false}
        if [ -s ${keyFile} ]; then
          LLAMA_SWAP_API_KEY=$(${pkgs.coreutils}/bin/head -n1 ${keyFile})
          export LLAMA_SWAP_API_KEY
          config=${swapConfig true}
        fi
        exec ${pkgs.llama-swap}/bin/llama-swap --listen 127.0.0.1:8094 --config "$config" \
          -config-dir ${root}/config -watch-config
      '';
      Restart = "on-failure";
    };
  };

  # Auto-add: a model file dropped in models/ (text .gguf) or image-models/checkpoints/ (SDXL)
  # gets a default entry at the end of config/models.yaml, marked "# Added automatically".
  # Entries are never removed; an `# ignore: <file name>` line keeps a file out. Runs at login
  # and whenever one of these folders changes (it waits for a file still being copied).
  systemd.user.services.models-autoadd = {
    description = "Add new model files to llama-swap's list (config/models.yaml)";
    wantedBy = [ "default.target" ];
    path = [ pkgs.llama-swap ]; # llama-swap -validate checks each new list
    serviceConfig = {
      Type = "oneshot";
      ExecStart = "${pkgs.python3}/bin/python3 ${root}/monitor/models_yaml.py --scan"
        + " --swap-config ${swapConfig false}";
    };
  };
  systemd.user.paths.models-autoadd = {
    wantedBy = [ "default.target" ];
    pathConfig.PathChanged = [ models "${images}/checkpoints" ];
  };
}
