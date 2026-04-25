# Optional open-source / no-paid-model guide

This project can run without OpenAI or Anthropic if you use one of these paths:

## Path 1 — Local Ollama on your Mac

Best for: fully local testing, no API bill.

Recommended models for this project:

```bash
ollama pull qwen2.5-coder:7b
ollama pull gemma3:4b
```

Run with:

```bash
issue2pr --provider ollama --model ollama_chat/qwen2.5-coder:7b --repo /path/to/repo --issue-file /path/to/issue.md
```

Notes:
- `qwen2.5-coder:7b` is a better first choice for coding than Gemma.
- `gemma3:4b` is lighter and useful when your laptop has less memory.
- Small local models may need narrower issues and stronger tests.

## Path 2 — Hugging Face token

Best for: you want hosted open models without using OpenAI/Anthropic.

Set your token:

```bash
export HF_TOKEN="hf_..."
```

Example serverless model:

```bash
issue2pr --provider huggingface --model huggingface/meta-llama/Llama-3.3-70B-Instruct --repo /path/to/repo --issue-file /path/to/issue.md
```

Example via HF inference provider routing:

```bash
issue2pr --provider huggingface --model huggingface/together/deepseek-ai/DeepSeek-R1 --repo /path/to/repo --issue-file /path/to/issue.md
```

## Path 3 — GitHub Models

Best for: cheap / convenient access to many OSS models through one API key.

```bash
export GITHUB_API_KEY="..."
issue2pr --provider github --model github/Phi-4 --repo /path/to/repo --issue-file /path/to/issue.md
```

## Path 4 — Auto mode

`auto` tries providers in this order:

1. OpenAI
2. Anthropic
3. local Ollama
4. Hugging Face
5. GitHub Models

So if you have no paid key but Ollama is running, the app will keep going.

```bash
issue2pr --provider auto --repo /path/to/repo --issue-file /path/to/issue.md
```

## Advanced: your own OpenAI-compatible endpoint

If you later host a model behind vLLM, LM Studio, llamafile, or another OpenAI-compatible API, the cleanest route is to put LiteLLM Proxy in front of it and then point the project at that alias. That keeps the agent orchestration code unchanged.
