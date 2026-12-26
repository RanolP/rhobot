"""Takes the singing voice out of a song with Meta's DeFormer. Run by measure.ts as `python -I measure-vocals.py <job dir>`.

The job dir holds the song as mix.wav (stereo, 44.1 kHz); it gets vocals.wav, and a.wav, the same in mono for measure-voice.py.
Code and weights are CC BY-NC 4.0 (github.com/facebookresearch/DeFormer), so what comes out is for non-commercial use.
"""
import dataclasses
import json
import sys
import time
from pathlib import Path

JOB = Path(sys.argv[1])
(JOB / "started").touch()

import mlx.core as mx  # noqa: E402
import mlx.nn  # noqa: E402
import numpy as np  # noqa: E402
import torch  # noqa: E402
from deformer import Separator, load_model, read_audio, write_audio  # noqa: E402

WEIGHTS = "https://huggingface.co/facebook/DeFormer/resolve/5e8783ca563f997dc697bc10c0241a1e42d63ee7/deformer_s.pt"
SHA256 = "b29e871046261030f0d8a589d7d5f6db57b5779897cd9c0c4ede0c9f18dd2718"
PART_BYTES = 1_000_000_000


def weights():
    path = Path(torch.hub.get_dir()) / "checkpoints" / f"deformer_s-{SHA256[:8]}.pt"
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        torch.hub.download_url_to_file(WEIGHTS, str(path), hash_prefix=SHA256, progress=False)
    return path


def to_mlx(tensor, dtype):
    return mx.array(tensor.detach().float().cpu().numpy()).astype(dtype)


def in_parts(run, x, row_bytes):
    """run on a few rows of x at a time: the rows do not see each other, and all at once they outgrow the memory."""
    size = max(1, PART_BYTES // row_bytes)
    out = []
    for at in range(0, len(x), size):
        out.append(run(x[at : at + size]))
        mx.eval(out[-1])
    return mx.concatenate(out)


def linear(layer, dtype):
    weight, bias = to_mlx(layer.weight, dtype).T, to_mlx(layer.bias, dtype)
    return lambda x: x @ weight + bias


def layer_norm(layer, dtype):
    weight, bias = to_mlx(layer.weight, dtype), to_mlx(layer.bias, dtype)
    return lambda x: mx.fast.layer_norm(x, weight, bias, layer.eps)


def attention(layer, dtype):
    """DeFormer's ResidualAttention in MLX, for [rows, tokens, width]."""
    a = layer.attn
    heads, head = a.num_heads, a.head_dim
    norm, qkv, project = layer_norm(layer.norm, dtype), linear(a.qkv, dtype), linear(a.out, dtype)
    q_scale, k_scale = to_mlx(a.q_norm.scale, dtype), to_mlx(a.k_norm.scale, dtype)
    cos, sin = (to_mlx(t, dtype) for t in a.rope(layer.ids))

    def turned(x, scale, eps):
        x = mx.fast.rms_norm(x, scale, eps)
        return x * cos + mx.stack([-x[..., 1::2], x[..., 0::2]], axis=-1).reshape(x.shape) * sin

    def run(x):
        rows, tokens, width = x.shape
        q, k, v = qkv(norm(x)).reshape(rows, tokens, 3, heads, head).transpose(2, 0, 3, 1, 4)
        o = mx.fast.scaled_dot_product_attention(turned(q, q_scale, a.q_norm.eps), turned(k, k_scale, a.k_norm.eps), v, scale=head**-0.5)
        return x + project(o.transpose(0, 2, 1, 3).reshape(rows, tokens, width))

    return lambda x: in_parts(run, x, 2 * x.shape[1] * (20 * x.shape[2] + heads * x.shape[1]))


def mlp(layer, dtype):
    norm, widen, narrow = layer_norm(layer.norm, dtype), linear(layer.mlp[0], dtype), linear(layer.mlp[2], dtype)
    return lambda x: in_parts(lambda part: part + narrow(mlx.nn.gelu(widen(norm(part)))), x, 2 * x[0].size * 16)


def axial(block, dtype):
    along_time, along_freq, then = attention(block.time_attn, dtype), attention(block.freq_attn, dtype), mlp(block.mlp, dtype)

    def run(x):
        slots, freq, times, width = x.shape
        x = along_time(x.transpose(1, 0, 2, 3).reshape(freq, slots * times, width)).reshape(freq, slots, times, width)
        x = along_freq(x.transpose(2, 1, 0, 3).reshape(times, slots * freq, width)).reshape(times, slots, freq, width)
        return then(x).transpose(1, 2, 0, 3)

    return run


class InMlx(torch.nn.Module):
    """Stands in for torch layers with the MLX steps that do the same."""

    def __init__(self, steps, dtype):
        super().__init__()
        self.steps, self.dtype = steps, dtype

    def forward(self, x):
        y = to_mlx(x, self.dtype)
        for step in self.steps:
            y = step(y)
        return torch.from_numpy(np.array(y.astype(mx.float32))).to(x.device)


class OneByOne(torch.nn.Module):
    """A layer that takes one item of a batch at a time."""

    def __init__(self, inner):
        super().__init__()
        self.inner = inner

    def forward(self, x):
        return torch.stack([self.inner(item) for item in x])


class Vocals(torch.nn.Module):
    """DeFormer.forward for one stem: the stems part before the decoder, which treats each alone, so the other eleven are not decoded.

    The attention, nearly all of the work, runs in MLX: PyTorch builds its whole matrix (26 GB for one window) and takes many times as long.
    """

    def __init__(self, model, dtype=mx.bfloat16):
        super().__init__()
        self.model = model
        self.slot = model.cfg.sources.index("vocals")
        self.cfg = dataclasses.replace(model.cfg, sources=["vocals"])
        model.bottleneck.blocks = torch.nn.ModuleList([OneByOne(InMlx([axial(b, dtype) for b in model.bottleneck.blocks], dtype))])
        for fusion in model.fusions:
            fusion.attn, fusion.mlp = InMlx([attention(fusion.attn, dtype), mlp(fusion.mlp, dtype)], dtype), torch.nn.Identity()

    def forward(self, mix):
        m = self.model
        spec = m._stft(torch.nn.functional.pad(mix, (0, m.cfg.stft_padding())))
        latent, levels = m._encode(spec)
        x = m.bottleneck(latent)[:, self.slot].permute(0, 3, 1, 2)
        for fusion, up, (skip, sizes, sizes_in) in zip(m.fusions, m.upsamplers, reversed(levels)):
            x = (up.slots[self.slot] if hasattr(up, "slots") else up)(fusion(x, skip), sizes, sizes_in)
        return m._istft(x, len(mix))[..., : mix.shape[-1]]


def main():
    path = weights()
    mx.set_cache_limit(2 * PART_BYTES)
    wav, rate = read_audio(JOB / "mix.wav")
    began = time.monotonic()
    stem = Separator(Vocals(load_model(path, "mps")), overlap=0.25).separate(wav, rate)["vocals"]
    write_audio(JOB / "vocals.wav", stem, rate, "PCM_16")
    write_audio(JOB / "a.wav", stem.mean(0, keepdim=True), rate, "PCM_16")
    loud = lambda x: float(x.pow(2).mean().sqrt())  # noqa: E731
    out = {"took_seconds": round(time.monotonic() - began, 1), "share_of_loudness": round(loud(stem) / max(loud(wav), 1e-9), 2)}
    (JOB / "vocals.json").write_text(json.dumps(out))


if __name__ == "__main__":
    main()
