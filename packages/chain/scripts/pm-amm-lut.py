#!/usr/bin/env python3
"""Transcribe pm-AMM's lookup tables (sparkfun-labs/pm-amm @ d5b407b, anchor/programs/pm_amm/src/lut.rs) into
src/pm-amm-lut.json for pm-amm-math.ts. Each f64 literal is parsed as Rust parses it (correctly rounded, as Python's
float does) and written in its shortest round-trip form, so JSON.parse yields the same double.

    python3 -I packages/chain/scripts/pm-amm-lut.py <path to upstream lut.rs>
"""
import hashlib, json, re, sys, pathlib

EXPECTED_SHA256 = "6de9f081960f07b61ac2a8ba08098479e7271120961e57dc5ebaa96a45988c4d"

src_path = pathlib.Path(sys.argv[1])
raw = src_path.read_bytes()
digest = hashlib.sha256(raw).hexdigest()
if digest != EXPECTED_SHA256:
    sys.exit(f"{src_path}: sha256 {digest}, expected {EXPECTED_SHA256} (pm-amm @ d5b407b)")
text = raw.decode()

def const(name):
    m = re.search(rf"pub const {name}: \w+ = ([^;]+);", text)
    return m.group(1).strip()

def table(name):
    m = re.search(rf"pub const {name}: \[f64; (\d+)\] = \[(.*?)\];", text, re.S)
    values = [float(v) for v in re.findall(r"[-+0-9.eE]+", m.group(2))]
    assert len(values) == int(m.group(1)), name
    return values

out = {
    "comment": "Transcribed by packages/chain/scripts/pm-amm-lut.py from sparkfun-labs/pm-amm @ d5b407b "
    "anchor/programs/pm_amm/src/lut.rs. Do not edit.",
    "sourceSha256": digest,
    "n": int(const("LUT_N")),
    "zMin": float(const("LUT_Z_MIN")),
    "step": float(const("LUT_STEP")),
    "invStep": float(const("LUT_INV_STEP")),
    "phi": table("PHI_LUT"),
    "cdf": table("CDF_LUT"),
}
dest = pathlib.Path(__file__).resolve().parent.parent / "src" / "pm-amm-lut.json"
dest.write_text(json.dumps(out, separators=(",", ":")) + "\n")
print(f"wrote {dest} ({len(out['phi'])} + {len(out['cdf'])} values, source sha256 {digest})")
