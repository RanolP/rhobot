"""LoRA SFT of a 0-3 label classifier on Tinker, then base vs trained on held-out rows.

Run by src/research/tinker-train.ts as `uv run ... python sft_classify.py <job dir>`; the job dir holds config.json and data.jsonl
(rows: title, feed, label, split, source). Writes progress to stdout (the job log) and result.json at the end.
Besides the given test split, 60 rows of the train split whose source is "teacher" are held out as dev (seeded), so the evaluation
also has negatives (the behavioural test rows are all positive).
"""

import asyncio
import json
import random
import re
import sys
import time
from pathlib import Path

import tinker
from tinker import types

JOB = Path(sys.argv[1])
CFG = json.loads((JOB / "config.json").read_text())
ROWS = [json.loads(line) for line in (JOB / "data.jsonl").read_text().splitlines() if line.strip()]


def log(*args):
    print(time.strftime("%H:%M:%S"), *args, flush=True)


def user_text(row):
    return f"feed: {row.get('feed') or '?'}\ntitle: {row['title']}"


def make_renderer(tokenizer):
    """Inkling's own chat renderer when tml-renderers has it, else the tokenizer's chat template."""
    try:
        from tml_renderers import chat, renderers

        renderer = renderers.Inkling2()

        def prompt_tokens(system, user):
            msgs = chat.OpenAIMessage.from_openai_chat_dicts([{"role": "system", "content": system}, {"role": "user", "content": user}])
            spans, _parser = renderer.render_for_completion(msgs)
            tokens = []
            for span in spans:
                inner = getattr(span, "span", span)
                tokens.extend(list(inner.tokens))
            return tokens

        stops = renderer.stop()
        stop_tokens = []
        for s in stops if isinstance(stops, (list, tuple)) else [stops]:
            if isinstance(s, int):
                stop_tokens = [s]
                break
            if isinstance(s, (list, tuple)) and s and isinstance(s[0], int):
                stop_tokens = list(s)
                break
            if isinstance(s, str):
                stop_tokens = tokenizer.encode(s, add_special_tokens=False)
                break
        log("renderer: tml_renderers Inkling2, stop tokens", stop_tokens)
        return prompt_tokens, stop_tokens
    except Exception as e:  # noqa: BLE001 - fall back and say why
        log("tml_renderers unavailable, using chat template:", repr(e))

        def prompt_tokens(system, user):
            return tokenizer.apply_chat_template(
                [{"role": "system", "content": system}, {"role": "user", "content": user}], add_generation_prompt=True, tokenize=True, return_dict=False
            )

        eos = tokenizer.eos_token_id
        return prompt_tokens, [eos] if eos is not None else []


def parse_label(text):
    m = re.findall(r"[0-3]", text.split("</think>")[-1])
    return int(m[0]) if m else None


def metrics(pairs):
    """pairs: (gold, pred or None)."""
    n = len(pairs)
    if n == 0:
        return {}
    ok = sum(1 for g, p in pairs if p == g)
    unparsed = sum(1 for _, p in pairs if p is None)
    tp = sum(1 for g, p in pairs if g >= 2 and p is not None and p >= 2)
    fp = sum(1 for g, p in pairs if g < 2 and p is not None and p >= 2)
    fn = sum(1 for g, p in pairs if g >= 2 and (p is None or p < 2))
    mae = sum(abs(g - (p if p is not None else 1.5)) for g, p in pairs) / n
    out = {"n": n, "exact": round(ok / n, 3), "mae": round(mae, 3), "unparsed": unparsed, "posRecall": round(tp / (tp + fn), 3) if tp + fn else None}
    if tp + fp:
        out["posPrecision"] = round(tp / (tp + fp), 3)
    return out


async def main():
    started = time.time()
    rng = random.Random(17)
    train = [r for r in ROWS if r["split"] == "train"]
    test = [r for r in ROWS if r["split"] == "test"]
    teacher = [r for r in train if r.get("source", "teacher") == "teacher"]
    rng.shuffle(teacher)
    dev = teacher[:60]
    dev_ids = {id(r) for r in dev}
    train = [r for r in train if id(r) not in dev_ids]
    log(f"rows {len(ROWS)}: train {len(train)}, dev {len(dev)}, test {len(test)}")

    service = tinker.ServiceClient(display_name=CFG["name"])
    trainer = await service.create_lora_training_client(base_model=CFG["base_model"], rank=CFG["rank"])
    tokenizer = trainer.get_tokenizer()
    prompt_tokens, stop_tokens = make_renderer(tokenizer)
    system = CFG["system"]

    def datum(row):
        p = prompt_tokens(system, user_text(row))
        c = tokenizer.encode(str(row["label"]), add_special_tokens=False) + stop_tokens
        full = p + c
        weights = [0.0] * (len(p) - 1) + [1.0] * len(c)
        return types.Datum(model_input=types.ModelInput.from_ints(full[:-1]), loss_fn_inputs={"target_tokens": full[1:], "weights": weights})

    data = [datum(r) for r in train]
    log("example prompt:", tokenizer.decode(prompt_tokens(system, user_text(train[0]))[-60:]))
    bs = CFG["batch_size"]
    step = 0
    losses = []
    for epoch in range(CFG["epochs"]):
        rng.shuffle(data)
        for i in range(0, len(data), bs):
            batch = data[i : i + bs]
            fb = trainer.forward_backward(batch, "cross_entropy")
            opt = trainer.optim_step(types.AdamParams(learning_rate=CFG["learning_rate"]))
            res = await fb
            await opt
            tot = sum(float(sum(d.loss_fn_inputs["weights"].tolist())) for d in batch)
            lp = sum(
                float(x) * float(w)
                for out, d in zip(res.loss_fn_outputs, batch)
                for x, w in zip(out["logprobs"].tolist(), d.loss_fn_inputs["weights"].tolist())
            )
            loss = -lp / tot if tot else 0.0
            losses.append(round(loss, 4))
            step += 1
            log(f"epoch {epoch} step {step} loss {loss:.4f}")

    ckpt = await trainer.save_weights_for_sampler(name="final")
    log("checkpoint", ckpt.path)
    base = await service.create_sampling_client(base_model=CFG["base_model"])
    tuned = await service.create_sampling_client(model_path=ckpt.path)

    async def predict(client, row, max_tokens):
        p = prompt_tokens(system, user_text(row))
        res = await client.sample(prompt=types.ModelInput.from_ints(p), num_samples=1, sampling_params=types.SamplingParams(max_tokens=max_tokens, temperature=0.0))
        text = tokenizer.decode(res.sequences[0].tokens, skip_special_tokens=True)
        return parse_label(text), text[-120:]

    result = {"checkpoint": ckpt.path, "config": {k: v for k, v in CFG.items() if k != "system"}, "losses": losses, "eval": {}, "rows": []}
    for split_name, split in (("test", test), ("dev", dev)):
        base_preds = await asyncio.gather(*[predict(base, r, 512) for r in split])
        tuned_preds = await asyncio.gather(*[predict(tuned, r, 16) for r in split])
        result["eval"][split_name] = {
            "base": metrics([(r["label"], b[0]) for r, b in zip(split, base_preds)]),
            "lora": metrics([(r["label"], t[0]) for r, t in zip(split, tuned_preds)]),
        }
        for r, b, t in zip(split, base_preds, tuned_preds):
            result["rows"].append({"split": split_name, "title": r["title"], "gold": r["label"], "base": b[0], "lora": t[0], "baseTail": b[1] if b[0] is None else None})
        log(split_name, json.dumps(result["eval"][split_name]))
    result["seconds"] = round(time.time() - started)
    (JOB / "result.json").write_text(json.dumps(result, ensure_ascii=False, indent=1))
    log("done")


asyncio.run(main())
