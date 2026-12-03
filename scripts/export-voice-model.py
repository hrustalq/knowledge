#!/usr/bin/env python3
"""Export the pinned voice embedding model to ONNX (docs/features/89 § Chosen model).

Build input for `Dockerfile.api`'s `voice-model` stage, not a dev script: it
downloads `speechbrain/spkrec-ecapa-voxceleb`, wraps the three modules the
probe measured (fbank → sentence mean-var normalisation → ECAPA-TDNN) in one
`nn.Module`, and writes `ecapa.onnx` plus the fp32 external-data file beside it.

The graph's contract, and the only reader of it is
`apps/api/src/voice/voice.embedding.ts`: input `wav`, float32 `[1, T]`, 16 kHz
mono PCM; output `emb`, float32 `[1, 192]`. The export reproduced PyTorch's
embedding at cosine 1.000000 on all nine probe clips.

Weights are fetched here, at image-build time, and never at runtime — a
deployment that cannot reach huggingface.co must still recognise a voice.

Usage: `python export-voice-model.py /out/ecapa.onnx`.
"""

import os
import sys
import tempfile

import torch
import torch.nn as nn
from speechbrain.inference.speaker import EncoderClassifier
from speechbrain.utils.fetching import FetchConfig

# The commit the probe measured (docs/features/89 § Appendix), not `main`:
# a moving branch would let a rebuild silently change the weights behind a
# stored vector, which is exactly what the pinned model/dimension pair exists
# to prevent.
CHECKPOINT_REVISION = "0f99f2d0ebe89ac095bcc5903c4dd8f72b367286"


class Wrapper(nn.Module):
    """The probe's wrapper, verbatim (#1412 § Appendix): one clip in, one 192-d vector out."""

    def __init__(self, c):
        super().__init__()
        self.c = c

    def forward(self, wav: torch.Tensor) -> torch.Tensor:
        feats = self.c.mods.compute_features(wav)
        feats = self.c.mods.mean_var_norm(feats, torch.ones(1))
        emb = self.c.mods.embedding_model(feats, torch.ones(1))
        return emb.squeeze(0)


def main() -> int:
    out = sys.argv[1] if len(sys.argv) > 1 else "ecapa.onnx"
    # The checkpoint lands in a throwaway directory: the exported graph is the
    # only artifact this stage hands on, and the weights file it carries is the
    # external data beside it, not speechbrain's own copy.
    with tempfile.TemporaryDirectory() as savedir:
        classifier = EncoderClassifier.from_hparams(
            source="speechbrain/spkrec-ecapa-voxceleb",
            savedir=savedir,
            run_opts={"device": "cpu"},
            fetch_config=FetchConfig(revision=CHECKPOINT_REVISION),
        )
        classifier.eval()
        wrapper = Wrapper(classifier).eval()
        torch.onnx.export(
            wrapper,
            (torch.randn(1, 32000),),
            out,
            input_names=["wav"],
            output_names=["emb"],
            dynamic_axes={"wav": {1: "time"}},
            opset_version=17,
        )
    print(f"exported {out}: {os.path.getsize(out)} B, data {os.path.getsize(out + '.data')} B")
    return 0


if __name__ == "__main__":
    sys.exit(main())
