# -*- coding: utf-8 -*-
"""Local, offline BGE-small-zh-v1.5 embedding worker (research integration).

Newline-delimited JSON on stdin/stdout. No network, no API key, no memory-card writes.
The Node plugin owns the cache and feeds only texts; this process owns model execution.
"""
import argparse
import json
import sys
try:
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass
import time

ap = argparse.ArgumentParser()
ap.add_argument("--model", required=True)
ap.add_argument("--deps", default="")
args = ap.parse_args()
if args.deps:
    sys.path.insert(0, args.deps)
try:
    import numpy as np
    import onnxruntime as ort
    from tokenizers import Tokenizer

    model = args.model
    t0 = time.perf_counter()
    tokenizer = Tokenizer.from_file(model + "/tokenizer.json")
    tokenizer.enable_truncation(max_length=512)
    pad_id = tokenizer.token_to_id("[PAD]")
    tokenizer.enable_padding(pad_id=pad_id, pad_token="[PAD]")
    so = ort.SessionOptions()
    so.intra_op_num_threads = 4
    so.inter_op_num_threads = 1
    so.log_severity_level = 3
    session = ort.InferenceSession(model + "/onnx_model_quantized.onnx", sess_options=so, providers=["CPUExecutionProvider"])
    names = [i.name for i in session.get_inputs()]

    def encode(texts, batch=16):
        vectors = []
        for start in range(0, len(texts), batch):
            chunk = texts[start:start + batch]
            try:
                encs = tokenizer.encode_batch(chunk)
            except Exception as be:
                for idx, one in enumerate(chunk):
                    try:
                        tokenizer.encode(str(one))
                    except Exception as ie:
                        raise RuntimeError(f"encode_docs failed at batch {start}+{idx}, type={type(one).__name__}, len={len(str(one))}, head={repr(str(one)[:80])}: {ie}") from ie
                raise
            feed = {names[0]: [e.ids for e in encs], names[1]: [e.attention_mask for e in encs], names[2]: [e.type_ids for e in encs]}
            out = session.run(None, feed)[0]
            cls = out[:, 0, :].astype(np.float32)
            cls = cls / np.clip(np.linalg.norm(cls, axis=1, keepdims=True), 1e-12, None)
            vectors.extend(cls.tolist())
        return vectors

    print(json.dumps({"ready": True, "dim": len(encode(["ping"])[0]), "loadMs": round((time.perf_counter() - t0) * 1000, 1)}), flush=True)
except Exception as e:
    print(json.dumps({"ready": False, "error": f"{type(e).__name__}: {e}"}), flush=True)
    sys.exit(1)

INSTRUCTION = "为这个句子生成表示以用于检索相关文章："
for raw in sys.stdin:
    if not raw.strip():
        continue
    rid = None
    try:
        req = json.loads(raw)
        rid = req.get("id")
        op = req.get("op")
        if op == "encode_docs":
            texts = req.get("texts") or []
            vectors = encode([str(t) for t in texts])
            print(json.dumps({"id": rid, "ok": True, "vectors": vectors}, separators=(",", ":")), flush=True)
        elif op == "encode_query":
            vectors = encode([INSTRUCTION + str(req.get("text") or "")])
            print(json.dumps({"id": rid, "ok": True, "vector": vectors[0]}, separators=(",", ":")), flush=True)
        elif op == "shutdown":
            print(json.dumps({"id": rid, "ok": True}), flush=True)
            break
        else:
            print(json.dumps({"id": rid, "ok": False, "error": "unknown op"}), flush=True)
    except Exception as e:
        print(json.dumps({"id": rid, "ok": False, "error": f"{type(e).__name__}: {e}"}), flush=True)
