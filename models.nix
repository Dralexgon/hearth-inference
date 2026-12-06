# Every model llama-swap serves, by id (what apps ask for). Edit, commit, then
# `nix flake update alex-inference --flake ~/dotfiles` and rebuild (see README.md).
#   llm <name> <file in models/> <extra llama-server flags>
#   image <name> <sd-server flags>   (files in image-models/)
{ llm, image, zimage, models, images }:
{
  "qwen3.8-9b" = llm "Qwen 3.8 9B" "qwen3.8-9b-distill-uncensored-heretic-Q4_K_M.gguf" "--ctx-size 65536";
  # Nova's Lilith
  "qwen3.5-9b" = llm "Qwen 3.5 9B" "qwen3.5-9b-abliterated-huihui.gguf" "--ctx-size 65536";
  # Fireside's model: 128K context in one slot, eyes (the mmproj, on the CPU), and
  # --load-mode none: the experts --fit leaves on the CPU are loaded in RAM instead of
  # mmapped, or the kernel evicts them under memory pressure and prompts crawl.
  "gemma-4-26b" = llm "Gemma 4 26B A4B" "gemma-4-26B-A4B-it-ultra-uncensored-heretic-Q3_K_M.gguf" (
    "--ctx-size 131072 --parallel 1 --cache-ram 2048 --load-mode none"
    + " --mmproj ${models}/gemma-4-26B-A4B-it-mmproj-BF16.gguf --no-mmproj-offload"
  );

  "z-image-turbo" = image "Z-Image Turbo" (zimage "Qwen3-4B-Q5_K_M.gguf");
  "z-image-turbo-uncensored" = image "Z-Image Turbo (uncensored)" (zimage "Z-Image-AbliteratedV1.Q5_K_M.gguf");
  # ~12 GB of weights: only this one streams them from RAM (--offload-to-cpu)
  "chroma1-hd" = image "Chroma1-HD (uncensored)" (
    "--diffusion-model ${images}/diffusion_models/Chroma1-HD-Q5_K_S.gguf"
    + " --t5xxl ${images}/text_encoders/t5xxl_fp8_e4m3fn_scaled.safetensors --vae ${images}/vae/ae.safetensors"
    + " --offload-to-cpu --steps 26 --cfg-scale 3.5 --sampling-method euler"
  );
  "wai-illustrious" = image "WAI Illustrious v17 (anime SDXL)" (
    "-m ${images}/checkpoints/waiIllustriousSDXL_v170.safetensors --steps 28 --cfg-scale 6 --sampling-method euler_a"
  );
}
