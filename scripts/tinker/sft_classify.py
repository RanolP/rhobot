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

LINE_WEIGHT = 4.0  # what a row's whole line weighs in the loss, in label tokens


def log(*args):
    print(time.strftime("%H:%M:%S"), *args, flush=True)


def user_text(row):
    return f"feed: {row.get('feed') or '?'}\ntitle: {row['title']}"


def answer_text(row):
    """What the model learns to say: the label, and under it the row's line when it has one (src/mail/secretary.ts reads this format)."""
    return f"{row['label']}\n{row['line']}" if row.get("line") else str(row["label"])


def to_list(x):
    return x.tolist() if hasattr(x, "tolist") else list(x)


class Inkling:
    """Thinking Machines models refuse trainer.get_tokenizer(); tml-renderers is the supported way to render prompts, SFT examples and
    stops for them (https://tinker-docs.thinkingmachines.ai/cookbook/inkling/tml-renderers/). effort 0 keeps the base model's
    thinking short, the same for training and sampling."""

    def __init__(self, system):
        from tml_renderers import chat, renderers
        from tml_renderers import tinker as tml_tinker

        self.chat = chat
        self.adapt = tml_tinker
        self.renderer = renderers.Inkling2(effort=0.0)
        self.tokenizer = self.renderer.tokenizer
        self.system = system
        self.stop = [int(t) for t in to_list(self.renderer.stop())]
        log("renderer: tml_renderers Inkling2, stop tokens", self.stop)

    def _msgs(self, user, answer=None):
        dicts = [{"role": "system", "content": self.system}, {"role": "user", "content": user}]
        if answer is not None:
            dicts.append({"role": "assistant", "content": answer})
        return self.chat.OpenAIMessage.from_openai_chat_dicts(dicts)

    def prompt(self, user):
        """(ModelInput, parser) for sampling."""
        spans, parser = self.renderer.render_for_completion(self._msgs(user))
        return self.adapt.token_spans_to_tinker_model_input(spans), parser

    def datum(self, user, answer):
        """Cookbook convention: weights align with the rendered tokens; shift both by one for next-token targets."""
        example = self.renderer.render_for_sft(self._msgs(user, answer))[-1]
        model_input, weights = self.adapt.training_example_to_tinker_model_input_and_weights(example)
        tokens = to_list(model_input.to_ints())
        weights = [float(w) for w in to_list(weights)]
        if "\n" in answer:
            # A line has some 30 tokens and the label one: unscaled, the line takes nearly all of the loss and the labels get worse.
            label = answer.split("\n", 1)[0]
            alone = self.renderer.render_for_sft(self._msgs(user, label))[-1]
            alone_tokens = to_list(self.adapt.training_example_to_tinker_model_input_and_weights(alone)[0].to_ints())
            n = next((i for i, (a, b) in enumerate(zip(tokens, alone_tokens)) if a != b), min(len(tokens), len(alone_tokens)))
            if self.tokenizer.decode(tokens[n - 1 : n]).strip() != label:
                raise ValueError(f"the label is not a token of its own before the line: {self.tokenizer.decode(tokens[max(0, n - 3) : n + 3])!r}")
            tail = sum(weights[n:])
            if tail > LINE_WEIGHT:
                weights = weights[:n] + [w * LINE_WEIGHT / tail for w in weights[n:]]
        return types.Datum(
            model_input=types.ModelInput.from_ints(tokens[:-1]), loss_fn_inputs={"target_tokens": tokens[1:], "weights": weights[1:]}
        )

    def answer_text(self, parser, tokens):
        """The model's final text: parsed messages when the reply is well formed, else the raw decode after the last thinking."""
        try:
            parsed = parser.parse_tokens(tokens)
            texts = [m.content.text for m in parsed.messages if isinstance(getattr(m, "content", None), self.chat.Text)]
            if texts:
                return texts[-1]
        except Exception as e:  # noqa: BLE001 - a cut-off reply is scored as unparsed below
            log("parse failed:", type(e).__name__)
        return ""


def parse_label(text):
    m = re.findall(r"[0-3]", text)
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
    ink = Inkling(CFG["system"])
    data = [ink.datum(user_text(r), answer_text(r)) for r in train]
    tuned_tokens = 300 if any(r.get("line") for r in train) else 64
    d0 = data[0]
    trained = [t for t, w in zip(d0.loss_fn_inputs["target_tokens"].tolist(), d0.loss_fn_inputs["weights"].tolist()) if w > 0]
    log("example trained tokens:", trained, repr(ink.tokenizer.decode(trained)))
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

    # The checkpoint in use, asked with the same instruction and rows: scores from runs with another instruction are not comparable.
    current = await service.create_sampling_client(model_path=CFG["compare"]) if CFG.get("compare") else None

    async def predict(client, row, max_tokens):
        prompt, parser = ink.prompt(user_text(row))
        res = await client.sample(
            prompt=prompt, num_samples=1, sampling_params=types.SamplingParams(max_tokens=max_tokens, temperature=0.0, stop=ink.stop)
        )
        tokens = list(res.sequences[0].tokens)
        text = ink.answer_text(parser, tokens)
        line = text.split("\n", 1)[1].strip() if "\n" in text else None
        return parse_label(text), (text or ink.tokenizer.decode(tokens))[-120:], line

    result = {"checkpoint": ckpt.path, "config": {k: v for k, v in CFG.items() if k != "system"}, "losses": losses, "eval": {}, "rows": []}
    for split_name, split in (("test", test), ("dev", dev)):
        base_preds = await asyncio.gather(*[predict(base, r, 512) for r in split])
        tuned_preds = await asyncio.gather(*[predict(tuned, r, tuned_tokens) for r in split])
        current_preds = await asyncio.gather(*[predict(current, r, 300) for r in split]) if current else [None] * len(split)
        result["eval"][split_name] = {
            "base": metrics([(r["label"], b[0]) for r, b in zip(split, base_preds)]),
            "lora": metrics([(r["label"], t[0]) for r, t in zip(split, tuned_preds)]),
            **({"compare": metrics([(r["label"], c[0]) for r, c in zip(split, current_preds)])} if current else {}),
        }
        for r, b, t, c in zip(split, base_preds, tuned_preds, current_preds):
            compared = {"compare": c[0], **({"compareLine": c[2]} if c[2] else {})} if c else {}
            result["rows"].append({"split": split_name, "title": r["title"], "gold": r["label"], "base": b[0], "lora": t[0], "baseTail": b[1] if b[0] is None else None, **({"line": t[2]} if t[2] else {}), **compared})
        log(split_name, json.dumps(result["eval"][split_name]))
    result["seconds"] = round(time.time() - started)
    (JOB / "result.json").write_text(json.dumps(result, ensure_ascii=False, indent=1))
    log("done")


asyncio.run(main())
