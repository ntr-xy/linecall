#!/usr/bin/env python3 -I
"""Reference implementation that writes the golden vectors in this directory.

A third, independent implementation (Python standard library only) of every layout that crates/parallax-core (Rust)
and packages/core (TypeScript) share. Both test suites compare against the JSON written here; neither generates
vectors from itself. lmsr.json is the exception: it is a snapshot of the Rust implementation
(crates/parallax-core/examples/lmsr_snapshot.rs), since fixed-point outputs have no independent source.

    python3 -I vectors/reference.py           # rewrite the vectors
    python3 -I vectors/reference.py --check   # fail if any vector file differs from what this script produces

Both also check every stored spec file and blob (check_stored_specs).

Changing an existing vector is a protocol change. Bytes are lowercase hex; integers beyond 2^53 are decimal strings.
"""

import hashlib
import json
import struct
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent


def sha256(*parts: bytes) -> bytes:
    h = hashlib.sha256()
    for p in parts:
        h.update(p)
    return h.digest()


def label_bytes(label: str) -> bytes:
    """Deterministic 32 test bytes."""
    return sha256(b"parallax/test-vector\n", label.encode())


# --- JCS (integer-only RFC 8785) -------------------------------------------------------------------------------------

SAFE = 2**53 - 1


def jcs(v) -> str:
    if v is None:
        return "null"
    if v is True:
        return "true"
    if v is False:
        return "false"
    if isinstance(v, int):
        if abs(v) > SAFE:
            raise ValueError(f"unsafe integer {v}")
        return str(v)
    if isinstance(v, float):  # JSON numbers are doubles: 1.0 and 1E2 are the integers 1 and 100
        if v.is_integer() and abs(v) <= SAFE:
            return str(int(v))
        raise ValueError(f"not a safe integer: {v}")
    if isinstance(v, str):
        v.encode("utf-8")  # raises on lone surrogates
        return json.dumps(v, ensure_ascii=False)
    if isinstance(v, list):
        return "[" + ",".join(jcs(x) for x in v) + "]"
    if isinstance(v, dict):
        keys = sorted(v, key=lambda k: k.encode("utf-16-be"))  # UTF-16 code unit order
        return "{" + ",".join(json.dumps(k, ensure_ascii=False) + ":" + jcs(v[k]) for k in keys) + "}"
    raise ValueError(f"not JSON: {type(v)}")


def jcs_vectors():
    # (name, input JSON text, expected canonical text). Expected outputs are written out by hand and also checked
    # against jcs() above, so the vector does not merely echo the implementation.
    cases = [
        ("empty object", "{}", "{}"),
        ("empty array", "[]", "[]"),
        ("literals", "[null, true, false]", "[null,true,false]"),
        ("integers", "[0, -1, 1, 9007199254740991, -9007199254740991]", "[0,-1,1,9007199254740991,-9007199254740991]"),
        ("negative zero is zero", "-0", "0"),
        ("whitespace removed", ' { "a" : [ 1 , 2 ] } ', '{"a":[1,2]}'),
        ("keys sorted", '{"b":1,"a":2,"c":{"z":0,"y":1}}', '{"a":2,"b":1,"c":{"y":1,"z":0}}'),
        ("key order is by code unit, not length", '{"aa":1,"b":2,"a":3}', '{"a":3,"aa":1,"b":2}'),
        ("uppercase sorts before lowercase", '{"a":1,"B":2,"_":3}', '{"B":2,"_":3,"a":1}'),
        # U+1F600 is the surrogate pair D83D DE00, which sorts before U+E000 in UTF-16 but after it in UTF-8/code points.
        ("UTF-16 order, not code point order", '{"\\ue000":1,"\\ud83d\\ude00":2}', '{"\U0001F600":2,"":1}'),
        ("short escapes", '"\\b\\f\\n\\r\\t\\"\\\\"', '"\\b\\f\\n\\r\\t\\"\\\\"'),
        ("other controls as lowercase \\u00xx", '"\\u0000\\u001f\\u000B"', '"\\u0000\\u001f\\u000b"'),
        ("slash and DEL are not escaped", '"\\/\\u007f"', '"/\x7f"'),
        ("non-ASCII as literal UTF-8", '"\\u00e9\\u4e2d\\ud83d\\ude00"', '"é中\U0001F600"'),
        ("nesting", '{"x":[{"b":[],"a":{}}]}', '{"x":[{"a":{},"b":[]}]}'),
        ("integer spelled with exponent or fraction", "[1E2, 1.0, 5e0]", "[100,1,5]"),
    ]
    out = []
    for name, text, want in cases:
        got = jcs(json.loads(text))
        assert got == want, (name, got, want)
        out.append({"name": name, "input": text, "canonical": want})
    # Values (as JSON text) that canonicalize must refuse.
    reject_values = [
        ("fraction", "1.5"),
        ("unsafe integer", "9007199254740992"),
        ("unsafe negative integer", "-9007199254740992"),
        ("float in nested object", '{"a":[0.1]}'),
        ("overflow to infinity", "1e400"),
        ("lone high surrogate", '"\\ud800"'),
        ("lone low surrogate in key", '{"\\udc00":1}'),
    ]
    for name, text in reject_values:
        try:
            jcs(json.loads(text))
        except (ValueError, UnicodeEncodeError, OverflowError):
            continue
        raise AssertionError(f"reference accepted {name}")
    # Byte strings that are not canonical, so parseCanonical / spec hashing must refuse them.
    reject_bytes = [
        ("whitespace", b'{"a": 1}'),
        ("unsorted keys", b'{"b":1,"a":2}'),
        ("duplicate keys", b'{"a":1,"a":1}'),
        ("fraction spelling of an integer", b'{"a":1.0}'),
        ("exponent spelling", b'{"a":1e2}'),
        ("negative zero", b'{"a":-0}'),
        ("unnecessary escape", b'{"a":"\\u0041"}'),
        ("uppercase hex escape", b'"\\u001F"'),
        ("trailing newline", b'{"a":1}\n'),
        ("byte order mark", b'\xef\xbb\xbf{"a":1}'),
        ("invalid UTF-8", b'"\xff"'),
        ("not JSON", b"{a:1}"),
    ]
    for name, b in reject_bytes:
        try:
            ok = jcs(json.loads(b.decode("utf-8"))).encode() == b
        except (ValueError, UnicodeDecodeError):
            ok = False
        assert not ok, f"reference accepted bytes: {name}"
    return {
        "canonicalize": out,
        "rejectValue": [{"name": n, "input": t} for n, t in reject_values],
        "rejectBytes": [{"name": n, "hex": b.hex()} for n, b in reject_bytes],
    }


# --- Spec ------------------------------------------------------------------------------------------------------------

SPEC_TAG = b"parallax/spec/v1\n"

# Tokyo Yasukuni-dori, the spike S2 recipe in the v1 schema (YOLOX-m at 640x640, the model every spike count used,
# and the greedy_iou_v1 tracker), with a view of test blobs. The stream is not in the spec: the feed names it.
TOKYO_SPEC = {
    "schema": 1,
    "source": {
        "platform": "youtube",
        "rung": {"width": 1280, "height": 720, "fps": 30, "codec": "avc1.4d401f"},
    },
    "window": {"lengthS": 60, "prerollS": 5, "postrollS": 5},
    "decode": {
        "ffmpeg": "9.0",
        "convert": {"rounding": "accurate", "chroma": "bilinear", "fullChromaInterpolation": False,
                    "matrix": "bt709", "range": "tv"},
        "resize": {"scaler": "bilinear"},
        "sampleEvery": 3,
    },
    "detector": {
        "kind": "yolox",
        "sha256": "21ff6cfdeb53b013bac2249599e55f00bff3cfdfdab37ed7a4620818c1d15b3f",
        "input": [640, 640],
        "roi": [2300, 5000, 8200, 9800],
        "classes": [2, 5, 7],
        "conf": 300,
        "nms": 500,
        "contain": 800,
        "ort": "1.31.1",
        "provider": "cpu",
        "threads": 8,
    },
    "metric": {
        "kind": "line_crossing",
        "line": [2500, 7600, 8000, 7600],
        "band": 60,
        "tracker": {"kind": "greedy_iou_v1", "iouMin": 200, "maxAgeSamples": 4},
    },
    "view": {
        "identity": {"kind": "sobel_orientation_v1", "mask": label_bytes("mask").hex(),
                     "reference": label_bytes("ref").hex(), "threshold": 700},
        "aim": {"kind": "edge_alignment_v1", "reference": label_bytes("aim ref").hex(),
                "maxShift": 2, "maxScale": 34, "maxRoll": 34},
    },
}

# Another view of the same camera: other blobs, threshold and tolerances.
ANOTHER_VIEW = {
    "identity": {"kind": "sobel_orientation_v1", "mask": label_bytes("mask 2").hex(),
                 "reference": label_bytes("ref 2").hex(), "threshold": 800},
    "aim": {"kind": "edge_alignment_v1", "reference": label_bytes("aim ref 2").hex(),
            "maxShift": 1, "maxScale": 20, "maxRoll": 20},
}


def tokyo_v2():
    """The Tokyo recipe on YOLOX-m 640x320 with the greedy_iou_v2 tracker (side-ambiguity joins)."""
    spec = json.loads(json.dumps(TOKYO_SPEC))
    spec["detector"]["sha256"] = "255ab6b6f02ffd49da9f5d31901060b7de53cd08f2a45c1edd3e4628e84bd074"
    spec["detector"]["input"] = [640, 320]
    spec["metric"]["tracker"] = {"kind": "greedy_iou_v2", "iouMin": 200, "maxAgeSamples": 4, "contain": 800}
    return spec


def with_change(path, value):
    """A copy of TOKYO_SPEC with one field replaced (value None deletes it)."""
    spec = json.loads(json.dumps(TOKYO_SPEC))
    node = spec
    for k in path[:-1]:
        node = node[k]
    if value is None:
        del node[path[-1]]
    else:
        node[path[-1]] = value
    return spec


def spec_vectors():
    canonical = jcs(TOKYO_SPEC).encode()
    valid = [
        {"name": "tokyo-yasukuni v1", "canonical": canonical.decode(), "hash": sha256(SPEC_TAG, canonical).hex()},
        {"name": "tokyo-yasukuni v2 (640x320, greedy_iou_v2)", "canonical": jcs(tokyo_v2()), "hash": None},
        {"name": "another view", "canonical": jcs(with_change(["view"], ANOTHER_VIEW)), "hash": None},
    ]
    for v in valid:
        v["hash"] = sha256(SPEC_TAG, v["canonical"].encode()).hex()
        v["recipe"] = recipe_of(json.loads(v["canonical"]))
    # Schema violations (canonical JSON, wrong content): decodeSpec must refuse them.
    invalid = [
        ("unknown top-level field", dict(TOKYO_SPEC, consensus={"quorum": 2})),
        ("unknown nested field", with_change(["decode", "cpuflags"], "0")),
        ("raw filter text instead of a scaler", with_change(["decode", "resize", "scaler"], "bilinear,metadata=mode=print")),
        ("resize flag (no effect on a BGR resize)", with_change(["decode", "resize"], {"scaler": "bilinear", "flags": ["accurate_rnd"]})),
        ("old single scaler field", with_change(["decode", "scaler"], "bilinear")),
        ("fast rounding with a chroma filter (no effect)", with_change(["decode", "convert"], {
            "rounding": "fast", "chroma": "bicubic", "matrix": "bt709", "range": "tv"})),
        ("fast rounding with full chroma interpolation (no effect)", with_change(["decode", "convert"], {
            "rounding": "fast", "fullChromaInterpolation": True, "matrix": "bt709", "range": "tv"})),
        ("area chroma (same pixels as bilinear)", with_change(["decode", "convert", "chroma"], "area")),
        ("accurate rounding without full chroma choice", with_change(["decode", "convert", "fullChromaInterpolation"], None)),
        ("full chroma interpolation as a number", with_change(["decode", "convert", "fullChromaInterpolation"], 0)),
        ("missing color matrix", with_change(["decode", "convert", "matrix"], None)),
        ("unknown color matrix", with_change(["decode", "convert", "matrix"], "bt2020")),
        ("unknown color range", with_change(["decode", "convert", "range"], "full")),
        ("tracker without kind", with_change(["metric", "tracker"], {"iouMin": 200, "maxAgeSamples": 4})),
        ("unknown tracker kind", with_change(["metric", "tracker"], {"kind": "greedy_iou_v3", "iouMin": 200, "maxAgeSamples": 4})),
        ("v1 tracker with contain", with_change(["metric", "tracker"], {"kind": "greedy_iou_v1", "iouMin": 200, "maxAgeSamples": 4, "contain": 800})),
        ("v2 tracker without contain", with_change(["metric", "tracker"], {"kind": "greedy_iou_v2", "iouMin": 200, "maxAgeSamples": 4})),
        ("missing view", with_change(["view"], None)),
        ("schema 2", with_change(["schema"], 2)),
        ("classes not ascending", with_change(["detector", "classes"], [7, 2, 5])),
        ("duplicate class", with_change(["detector", "classes"], [2, 2, 5])),
        ("input not a multiple of 32", with_change(["detector", "input"], [640, 330])),
        ("threshold above 1000", with_change(["detector", "conf"], 1300)),
        ("coordinate above 10000", with_change(["detector", "roi"], [2300, 5000, 8200, 10001])),
        ("empty roi", with_change(["detector", "roi"], [5000, 5000, 5000, 9800])),
        ("degenerate line", with_change(["metric", "line"], [2500, 7600, 2500, 7600])),
        ("uppercase codec", with_change(["source", "rung", "codec"], "avc1.4D401F")),
        ("ffmpeg patch version", with_change(["decode", "ffmpeg"], "9.0.2")),
        ("unknown detector kind", with_change(["detector", "kind"], "rtdetr")),
        ("view none (every spec has both checks)", with_change(["view"], {"kind": "none"})),
        ("view without aim", with_change(["view"], {"identity": TOKYO_SPEC["view"]["identity"]})),
        ("view without identity", with_change(["view"], {"aim": TOKYO_SPEC["view"]["aim"]})),
        ("old single-kind view", with_change(["view"], dict(TOKYO_SPEC["view"]["identity"]))),
        ("aim with a mask (it is in the reference)", with_change(["view", "aim", "mask"], label_bytes("mask").hex())),
        ("aim tolerance negative", with_change(["view", "aim", "maxShift"], -1)),
        ("aim without maxRoll", with_change(["view", "aim", "maxRoll"], None)),
        ("identity of the aim kind", with_change(["view", "identity", "kind"], "edge_alignment_v1")),
        ("identity threshold above 1000", with_change(["view", "identity", "threshold"], 1001)),
        ("a stream id in the spec", with_change(["source", "video"], "ErHJBXTmm2Q")),
        ("uppercase model hash", with_change(["detector", "sha256"], TOKYO_SPEC["detector"]["sha256"].upper())),
    ]
    return {
        "tag": SPEC_TAG.decode(),
        "valid": valid,
        "invalid": [{"name": n, "canonical": jcs(s)} for n, s in invalid],
        "notCanonical": [{"name": "pretty-printed tokyo", "text": json.dumps(TOKYO_SPEC, indent=2)}],
        "recipe": recipe_vectors(),
    }


# --- Detection recipe --------------------------------------------------------------------------------------------------
# The part of a spec that decides the detector's raw output (pre-NMS candidates) on a window's footage; dumped
# detections are keyed by its hash. In: source {platform, rung} (not which stream), window, decode, the detector without
# nms and contain. Out: nms, contain, metric, view.

DETECTION_RECIPE_TAG = b"parallax/detection-recipe/v1\n"


def detection_recipe(spec):
    return {
        "source": {"platform": spec["source"]["platform"], "rung": spec["source"]["rung"]},
        "window": spec["window"],
        "decode": spec["decode"],
        "detector": {k: v for k, v in spec["detector"].items() if k not in ("nms", "contain")},
    }


def recipe_of(spec):
    canonical = jcs(detection_recipe(spec))
    return {"canonical": canonical, "hash": sha256(DETECTION_RECIPE_TAG, canonical.encode()).hex()}


def recipe_vectors():
    # (name, path, value, whether the recipe changes): one field of TOKYO_SPEC changed at a time.
    cases = [
        ("view", ["view"], ANOTHER_VIEW, False),
        ("metric line", ["metric", "line"], [2500, 7000, 8000, 7000], False),
        ("metric band", ["metric", "band"], 90, False),
        ("tracker", ["metric", "tracker"], {"kind": "greedy_iou_v2", "iouMin": 200, "maxAgeSamples": 4, "contain": 800},
         False),
        ("nms", ["detector", "nms"], 450, False),
        ("contain", ["detector", "contain"], 900, False),
        ("roi", ["detector", "roi"], [2300, 5000, 8200, 9700], True),
        ("conf", ["detector", "conf"], 250, True),
        ("threads", ["detector", "threads"], 4, True),
        ("classes", ["detector", "classes"], [2, 7], True),
        ("input", ["detector", "input"], [640, 320], True),
        ("model sha256", ["detector", "sha256"], "255ab6b6f02ffd49da9f5d31901060b7de53cd08f2a45c1edd3e4628e84bd074",
         True),
        ("ort", ["detector", "ort"], "1.31.2", True),
        ("sampleEvery", ["decode", "sampleEvery"], 2, True),
        ("ffmpeg", ["decode", "ffmpeg"], "9.1", True),
        ("color matrix", ["decode", "convert", "matrix"], "bt601", True),
        ("resize scaler", ["decode", "resize", "scaler"], "bicubic", True),
        ("rung", ["source", "rung"], {"width": 1920, "height": 1080, "fps": 30, "codec": "avc1.640028"}, True),
        ("window length", ["window", "lengthS"], 30, True),
        ("preroll", ["window", "prerollS"], 10, True),
    ]
    base = recipe_of(TOKYO_SPEC)
    out = []
    for name, path, value, changes in cases:
        spec = with_change(path, value)
        assert jcs(spec) != jcs(TOKYO_SPEC), name
        recipe = recipe_of(spec)
        assert (recipe["hash"] != base["hash"]) == changes, name
        out.append({"name": name, "canonical": jcs(spec), "recipe": recipe, "changes": changes})
    return {"tag": DETECTION_RECIPE_TAG.decode(), "base": "tokyo-yasukuni v1", "cases": out}


# --- Status ------------------------------------------------------------------------------------------------------------

STATUS = [("ok", 0), ("view_mismatch", 1), ("missing_segments", 2), ("feed_down", 3)]
STATUS_CODE = dict(STATUS)
# The statuses a verifier may commit: computed from the window's own footage. The oracle refuses the others.
FOOTAGE_DERIVED = {"ok", "view_mismatch"}


def status_vectors():
    return {"statuses": [{"name": n, "code": c, "footageDerived": n in FOOTAGE_DERIVED} for n, c in STATUS]}


# --- Commitment ------------------------------------------------------------------------------------------------------

COMMIT_TAG = b"parallax/commit/v1\n"


def commitment_vectors():
    cases = [
        ("ok count", 57, "ok"),
        ("ok zero", 0, "ok"),
        ("ok u64 max", 2**64 - 1, "ok"),
        ("view mismatch", 0, "view_mismatch"),
    ]
    out = []
    for i, (name, value, status) in enumerate(cases):
        round_, verifier = label_bytes(f"round {i}"), label_bytes(f"verifier {i}")
        root, salt = label_bytes(f"evidence {i}"), label_bytes(f"salt {i}")
        pre = COMMIT_TAG + round_ + verifier + struct.pack("<Q", value) + root + bytes([STATUS_CODE[status]]) + salt
        assert len(pre) == 156
        out.append({
            "name": name, "round": round_.hex(), "verifier": verifier.hex(), "value": str(value),
            "evidenceRoot": root.hex(), "status": status, "salt": salt.hex(),
            "preimage": pre.hex(), "commitment": sha256(pre).hex(),
        })
    # Refused by the Reveal constructors: a value without ok, and any status not derived from footage.
    invalid = [{"name": f"{s} with a value", "value": "1", "status": s} for s, _ in STATUS[1:]]
    invalid += [{"name": f"{s} (not committable)", "value": "0", "status": s} for s, _ in STATUS if s not in FOOTAGE_DERIVED]
    return {"tag": COMMIT_TAG.decode(), "preimageLength": 156, "valid": out, "invalidReveal": invalid}


# --- MPEG-TS video payload -------------------------------------------------------------------------------------------

class Reject(Exception):
    pass


def crc32_mpeg2(data: bytes) -> int:
    crc = 0xFFFFFFFF
    for byte in data:
        crc ^= byte << 24
        for _ in range(8):
            crc = ((crc << 1) ^ 0x04C11DB7) & 0xFFFFFFFF if crc & 0x80000000 else (crc << 1) & 0xFFFFFFFF
    return crc


def video_payload(ts: bytes):
    """(payload, access_units): concatenated PES payloads of the single H.264 stream, and the PES count.

    Written independently of the TypeScript demuxer, with the same rule set: anything unaccounted for is Reject.
    """
    if not ts or len(ts) % 188:
        raise Reject("length")
    packets = []
    for n in range(len(ts) // 188):
        p = ts[n * 188:(n + 1) * 188]
        if p[0] != 0x47:
            raise Reject("sync")
        if p[1] & 0x80:
            raise Reject("transport error")
        if p[3] & 0xC0:
            raise Reject("scrambled")
        afc = (p[3] >> 4) & 3
        if afc == 0:
            raise Reject("reserved afc")
        body, disc = 4, False
        if afc in (2, 3):
            n_af = p[4]
            # Adaptation-only packets are filled by the field. With a payload the spec says <= 182, but YouTube's
            # packager emits 183 (an empty payload that still advances the continuity counter): accepted.
            if (afc == 2 and n_af != 183) or (afc == 3 and n_af > 183):
                raise Reject("adaptation field length")
            disc = n_af > 0 and bool(p[5] & 0x80)
            body = 5 + n_af
        packets.append({
            "pid": ((p[1] & 0x1F) << 8) | p[2], "pusi": bool(p[1] & 0x40), "cc": p[3] & 0x0F,
            "disc": disc, "payload": p[body:] if afc in (1, 3) else None,
        })

    def section(pkt, table_id):
        pl = pkt["payload"]
        if not pl:
            raise Reject("psi payload")
        sec = pl[1 + pl[0]:]
        if len(sec) < 3 or sec[0] != table_id or not sec[1] & 0x80:
            raise Reject("psi header")
        total = 3 + (((sec[1] & 0x0F) << 8) | sec[2])
        if total > len(sec) or total < 12:
            raise Reject("psi length")
        sec = sec[:total]
        if crc32_mpeg2(sec) != 0:
            raise Reject("psi crc")
        if sec[6] or sec[7]:
            raise Reject("multi-section")
        return sec

    def the_one(values, what):
        if not values or len(set(values)) != 1:
            raise Reject(what)
        return values[0]

    def pmt_pid(pat):
        if (len(pat) - 12) % 4:
            raise Reject("pat loop")
        entries = [pat[i:i + 4] for i in range(8, len(pat) - 4, 4)]
        pids = [((e[2] & 0x1F) << 8) | e[3] for e in entries if (e[0] << 8 | e[1]) != 0]
        if len(pids) != 1:
            raise Reject("pat programs")
        return pids[0]

    def h264_pid(pmt):
        i, end, pids = 12 + (((pmt[10] & 0x0F) << 8) | pmt[11]), len(pmt) - 4, []
        while i < end:
            if i + 5 > end:
                raise Reject("pmt entry")
            if pmt[i] == 0x1B:
                pids.append(((pmt[i + 1] & 0x1F) << 8) | pmt[i + 2])
            i += 5 + (((pmt[i + 3] & 0x0F) << 8) | pmt[i + 4])
        if i != end or len(pids) != 1:
            raise Reject("pmt streams")
        return pids[0]

    pmt = the_one([pmt_pid(section(k, 0)) for k in packets if k["pid"] == 0 and k["pusi"]], "pat")
    video = the_one([h264_pid(section(k, 2)) for k in packets if k["pid"] == pmt and k["pusi"]], "pmt")

    out, units, cc = bytearray(), [], None   # units: [declared payload length or None, bytes seen]
    for k in (k for k in packets if k["pid"] == video):
        if k["disc"]:
            raise Reject("discontinuity")
        if cc is not None and k["cc"] != (cc if k["payload"] is None else (cc + 1) % 16):
            raise Reject("continuity")
        cc = k["cc"]
        pl = k["payload"]
        if pl is None:
            continue
        if k["pusi"]:
            if units and units[-1][0] is not None and units[-1][0] != units[-1][1]:
                raise Reject("pes length")
            if len(pl) < 9 or pl[:3] != b"\x00\x00\x01" or not 0xE0 <= pl[3] <= 0xEF or pl[6] & 0xC0 != 0x80:
                raise Reject("pes header")
            hdr = 9 + pl[8]
            if hdr > len(pl):
                raise Reject("pes header spans packets")
            size = (pl[4] << 8) | pl[5]
            if size and size < 3 + pl[8]:
                raise Reject("pes length")
            units.append([size - 3 - pl[8] if size else None, 0])
            pl = pl[hdr:]
        elif not units:
            raise Reject("payload before pes")
        units[-1][1] += len(pl)
        out += pl
    if not units or (units[-1][0] is not None and units[-1][0] != units[-1][1]):
        raise Reject("no pes or pes length")
    return bytes(out), len(units)


def packet_info(ts: bytes):
    """(pid, pusi, adaptation length or None, payload offset) per packet, to aim mutations at real structures."""
    info = []
    for n in range(len(ts) // 188):
        p = ts[n * 188:(n + 1) * 188]
        afc = (p[3] >> 4) & 3
        af = p[4] if afc & 2 else None
        info.append((((p[1] & 0x1F) << 8) | p[2], bool(p[1] & 0x40), af, n * 188 + (5 + af if afc & 2 else 4)))
    return info


def mutate(ts: bytes, m) -> bytes:
    kind = m["kind"]
    if kind == "truncate":
        return ts[:m["length"]]
    if kind == "xor_byte":
        b = bytearray(ts)
        b[m["offset"]] ^= m["mask"]
        return bytes(b)
    if kind == "drop_packet":
        i = m["index"]
        return ts[:i * 188] + ts[(i + 1) * 188:]
    if kind == "duplicate_packet":
        i = m["index"]
        return ts[:(i + 1) * 188] + ts[i * 188:]
    raise ValueError(kind)


def mpegts_vectors():
    fixtures = []
    for f in sorted((HERE / "mpegts").glob("*.mpegts")):
        ts = f.read_bytes()
        payload, units = video_payload(ts)
        fixtures.append({"file": f"mpegts/{f.name}", "sha256": sha256(ts).hex(), "payloadSha256": sha256(payload).hex(),
                         "accessUnits": units})
    by_name = {x["file"]: x for x in fixtures}
    slice_ = "mpegts/tokyo-4612030-itag95-muxed.mpegts"
    whole = "mpegts/boston-4849211-itag95-whole.mpegts"
    assert by_name[slice_]["payloadSha256"] == by_name["mpegts/tokyo-4612030-itag232-video.mpegts"]["payloadSha256"], \
        "muxed and video-only fixtures must share their video payload"
    # The whole segment: 2 s at 30 fps, payload hash as recorded by spike S1 through ffmpeg (Annex-B passthrough).
    assert by_name[whole]["accessUnits"] == 60
    assert by_name[whole]["payloadSha256"] == "f3d3caf7b1614bf3295cc71371476b86b7fe10ef762a23e7de23849c8d81fa98"

    s_ts, w_ts = (HERE / slice_).read_bytes(), (HERE / whole).read_bytes()
    s_info, w_info = packet_info(s_ts), packet_info(w_ts)
    vid = next(pid for pid, pusi, _, _ in s_info[2:3])  # packet 2 of the slice is its first video PES start
    pat_payload = s_info[0][3]
    pat_crc_last = pat_payload + 1 + s_ts[pat_payload] + 3 + (((s_ts[pat_payload + 2 + s_ts[pat_payload]] & 0x0F) << 8)
                                                              | s_ts[pat_payload + 3 + s_ts[pat_payload]]) - 1
    stuffing = 6  # inside the PAT packet's adaptation field (it carries 166 bytes of stuffing)
    assert s_info[0][2] is not None and s_info[0][2] > stuffing and s_ts[stuffing] == 0xFF
    # A video packet with an adaptation field that has a flags byte: its discontinuity bit is 0x80 of that byte.
    af_pkt = next(i for i, (pid, _, af, _) in enumerate(w_info) if pid == vid and af and af > 0)
    assert (s_ts[3] >> 4) & 3 == 3 and s_ts[4] == 166
    # A video packet whose adaptation field fills it (183 bytes, empty payload, as YouTube emits): 183 ^ 0x0F = 184.
    full_af = next(i for i, (pid, _, af, _) in enumerate(w_info) if pid == vid and af == 183)
    assert (w_ts[full_af * 188 + 3] >> 4) & 3 == 3
    # The slice's first video PES is bounded (non-zero PES_packet_length): corrupt the length's low byte.
    pes_len_lo = s_info[2][3] + 5
    assert (s_ts[s_info[2][3] + 4] << 8 | s_ts[pes_len_lo]) != 0
    # The whole segment's last video PES start: truncating there leaves a valid stream that is one frame short.
    last_unit = max(i for i, (pid, pusi, _, _) in enumerate(w_info) if pid == vid and pusi)

    def m(name, base, **mutation):
        return {"name": name, "base": base, "mutation": mutation}

    reject = [
        m("empty", slice_, kind="truncate", length=0),
        m("partial packet", slice_, kind="truncate", length=188 * 10 + 100),
        m("bad sync byte", slice_, kind="xor_byte", offset=188 * 5, mask=0x01),
        m("lost video packet", slice_, kind="drop_packet", index=3),
        m("repeated video packet", slice_, kind="duplicate_packet", index=3),
        m("PAT CRC corrupted", slice_, kind="xor_byte", offset=pat_crc_last, mask=0xFF),
        m("no PAT", slice_, kind="drop_packet", index=0),
        m("no PMT", slice_, kind="drop_packet", index=1),
        m("payload before first PES start", slice_, kind="drop_packet", index=2),
        m("transport error", slice_, kind="xor_byte", offset=188 * 3 + 1, mask=0x80),
        m("scrambled", slice_, kind="xor_byte", offset=188 * 3 + 3, mask=0x80),
        m("PES length disagrees with its payload", slice_, kind="xor_byte", offset=pes_len_lo, mask=0x01),
        # Packet 0 (PAT) has adaptation + payload with a 166-byte field; making it adaptation-only leaves it short.
        m("adaptation-only packet with a short adaptation field", slice_, kind="xor_byte", offset=3, mask=0x10),
        m("adaptation field overruns the packet", whole, kind="xor_byte", offset=full_af * 188 + 4, mask=0x0F),
        m("discontinuity indicator on video", whole, kind="xor_byte", offset=af_pkt * 188 + 5, mask=0x80),
        m("lost packet inside an unbounded IDR PES", whole, kind="drop_packet", index=w_info.index(
            next(x for x in w_info if x[0] == vid and x[1])) + 1),
    ]
    same = [m("adaptation-field stuffing changed", slice_, kind="xor_byte", offset=stuffing, mask=0x0F)]
    short = [dict(m("truncated at a PES boundary", whole, kind="truncate", length=last_unit * 188), accessUnits=59)]

    for v in reject:
        try:
            video_payload(mutate((HERE / v["base"]).read_bytes(), v["mutation"]))
        except Reject:
            continue
        raise AssertionError(f"reference accepted reject vector: {v['name']}")
    for v in same:
        base = (HERE / v["base"]).read_bytes()
        assert mutate(base, v["mutation"]) != base and video_payload(mutate(base, v["mutation"])) == video_payload(base)
    for v in short:
        payload, units = video_payload(mutate((HERE / v["base"]).read_bytes(), v["mutation"]))
        assert units == v["accessUnits"], units
        v["payloadSha256"] = sha256(payload).hex()
    return {"fixtures": fixtures, "reject": reject, "samePayload": same, "fewerAccessUnits": short}


# --- Evidence root -----------------------------------------------------------------------------------------------------

EVIDENCE_TAG = b"parallax/evidence/v2\n"


def evidence_root(segments) -> bytes:
    """segments: (sq, pdt_ms, dur_ms, payload_sha256) in strictly ascending sq."""
    sqs = [s[0] for s in segments]
    assert all(x < y for x, y in zip(sqs, sqs[1:]))
    return sha256(EVIDENCE_TAG, *(struct.pack("<QQI", sq, pdt, dur) + h for sq, pdt, dur, h in segments))


def evidence_vectors(real_window):
    base = 1796341015000
    synthetic = [
        ("empty window", []),
        ("one segment", [(4612030, base, 5000, label_bytes("payload 0"))]),
        ("three segments, a gap", [(10, base, 5000, label_bytes("payload a")), (11, base + 5000, 5000, label_bytes("payload b")),
                                   (13, base + 15000, 5000, label_bytes("payload c"))]),
        ("2 s segments", [(4849210, base, 2000, label_bytes("payload d")), (4849211, base + 2000, 2000, label_bytes("payload e"))]),
        ("largest values a JSON reading can carry", [(2**53 - 1, 2**53 - 1, 2**32 - 1, label_bytes("payload big"))]),
    ]

    def enc(segs):
        return [{"sq": str(sq), "pdtMs": str(pdt), "durMs": str(dur), "payloadHash": h.hex()} for sq, pdt, dur, h in segs]

    valid = [{"name": n, "segments": enc(segs), "root": evidence_root(segs).hex()} for n, segs in synthetic]
    real = [(sq, pdt, dur, bytes.fromhex(h)) for sq, pdt, dur, h in real_window["segments"]]
    valid.append({"name": "tokyo 2026-12-03T22:44:00Z (S1 sessions A, B, C)", "segments": enc(real), "root": evidence_root(real).hex()})
    # The same bytes at another time are different evidence.
    shifted = [(sq, pdt + 1, dur, h) for sq, pdt, dur, h in real]
    assert evidence_root(shifted) != evidence_root(real)
    valid.append({"name": "same bytes, 1 ms later", "segments": enc(shifted), "root": evidence_root(shifted).hex()})
    x, y = label_bytes("x"), label_bytes("y")
    reject = [
        {"name": "descending", "segments": enc([(11, base, 5000, x), (10, base + 5000, 5000, y)])},
        {"name": "duplicate sq", "segments": enc([(10, base, 5000, x), (10, base, 5000, x)])},
    ]
    return {"tag": EVIDENCE_TAG.decode(), "valid": valid, "reject": reject}


# --- Reading -----------------------------------------------------------------------------------------------------------

READING_TAG = b"parallax/reading/v2\n"
B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"


def base58(b: bytes) -> str:
    n, out = int.from_bytes(b, "big"), ""
    while n:
        n, r = divmod(n, 58)
        out = B58[r] + out
    return "1" * (len(b) - len(b.lstrip(b"\0"))) + out


def view_matches(view):
    """The view rule: identity's score reaches its threshold, and aim is measured within every tolerance."""
    i, a = view["identity"], view["aim"]
    aimed = a["measured"] and abs(a["tx"]) <= a["maxShift"] and abs(a["ty"]) <= a["maxShift"] \
        and abs(a["scale"]) <= a["maxScale"] and abs(a["roll"]) <= a["maxRoll"]
    return i["score"] >= i["threshold"] and aimed


def reading_vectors(specs):
    tokyo, another = specs["tokyo-yasukuni v1"], specs["another view"]
    start = 1796341020000  # a whole second
    # 15 contiguous 5 s segments covering [start - 5 s, start + 65 s), first one starting 542 ms before the range.
    segs = [(4612664 + i, start - 5542 + 5000 * i, label_bytes(f"reading payload {i}")) for i in range(15)]
    source = {"platform": "youtube", "id": "ErHJBXTmm2Q"}
    rotated = {"platform": "youtube", "id": "DoUOrTJbIu4"}

    def segments(chosen):
        return [{"sq": sq, "pdtMs": pdt, "durMs": 5000, "payloadHash": h.hex()} for sq, pdt, h in chosen]

    def root(chosen):
        return evidence_root([(sq, pdt, 5000, h) for sq, pdt, h in chosen]).hex()

    def reading(status, spec_hash, chosen, **extra):
        return dict({
            "schema": 2, "specHash": spec_hash, "source": source, "window": {"startMs": start, "lengthMs": 60000},
            "segments": segments(chosen), "evidenceRoot": root(chosen),
            "engine": {"version": "0.3.0", "ort": "1.31.1", "ffmpeg": "9.0.2", "modelSha256": TOKYO_SPEC["detector"]["sha256"]},
            "status": status,
        }, **extra)

    tol = {k: TOKYO_SPEC["view"]["aim"][k] for k in ("maxShift", "maxScale", "maxRoll")}
    identity = lambda score: {"kind": "sobel_orientation_v1", "score": score, "threshold": 700}
    aimed = lambda tx=1, ty=-2, scale=-30, roll=34: {"kind": "edge_alignment_v1", "measured": True, "tx": tx, "ty": ty,
                                                    "scale": scale, "roll": roll, **tol}
    unmeasured = {"kind": "edge_alignment_v1", "measured": False, **tol}
    matching = {"identity": identity(900), "aim": aimed()}
    events = [{"tMs": 412, "track": 7, "dir": 1, "cls": 2}, {"tMs": 59300, "track": 31, "dir": -1, "cls": 7}]
    line = {"kind": "line_crossing", "events": events}
    ok = reading("ok", tokyo, segs, value=2, view=matching, metric=line)
    # Identity below its threshold; aim still measured and within tolerance (both are always computed).
    mismatch = reading("view_mismatch", tokyo, segs, view={"identity": identity(412), "aim": aimed()})
    # The same camera, moved: identity matches, aim unmeasured.
    moved = reading("view_mismatch", tokyo, segs, view={"identity": identity(900), "aim": unmeasured})
    partial = segs[:7] + segs[9:]
    missing = reading("missing_segments", tokyo, partial)
    down = reading("feed_down", tokyo, [])
    assert view_matches(ok["view"]) and not view_matches(mismatch["view"]) and not view_matches(moved["view"])

    verifier = label_bytes("verifier account")
    valid = []
    for name, r, value in [("ok", ok, 2), ("view mismatch", mismatch, 0), ("view mismatch by aim", moved, 0),
                           ("missing segments", missing, 0), ("feed down", down, 0)]:
        c = jcs(r).encode()
        valid.append({"name": name, "reading": r, "canonical": c.decode(), "verifier": base58(verifier),
                      "digest": sha256(READING_TAG, verifier, c).hex(),
                      "reveal": {"value": str(value), "evidenceRoot": r["evidenceRoot"], "status": r["status"]}
                      if r["status"] in FOOTAGE_DERIVED else None})

    def with_(r, **kv):
        return dict(r, **kv)

    def without(r, key):
        return {k: v for k, v in r.items() if k != key}

    def first_segment(r, **kv):
        return with_(r, segments=[dict(r["segments"][0], **kv)] + r["segments"][1:])

    def lc(evs):
        return {"kind": "line_crossing", "events": evs}

    def view(identity_=None, aim_=None):
        return {"identity": identity_ or identity(900), "aim": aim_ or aimed()}

    invalid = [
        ("value disagrees with events", with_(ok, value=3)),
        ("failed reading with a value", with_(down, value=0)),
        ("failed reading with a metric", with_(down, metric=line)),
        ("failed reading with a view", with_(missing, view=matching)),
        ("feed down with segments", reading("feed_down", tokyo, segs[:1])),
        ("ok with no segments", reading("ok", tokyo, [], value=0, view=matching, metric=lc([]))),
        ("ok with a gap in its segments", reading("ok", tokyo, partial, value=2, view=matching, metric=line)),
        ("ok with identity below its threshold", with_(ok, view=view(identity(699)))),
        ("ok with an unmeasured aim", with_(ok, view=view(aim_=unmeasured))),
        ("ok with a shift one past its tolerance", with_(ok, view=view(aim_=aimed(tx=-3)))),
        ("ok with a scale one past its tolerance", with_(ok, view=view(aim_=aimed(scale=35)))),
        ("ok with a roll one past its tolerance", with_(ok, view=view(aim_=aimed(roll=-35)))),
        ("view mismatch whose view matches", with_(mismatch, view=view(identity(700), aimed(tx=2, ty=-2, scale=-34)))),
        ("view mismatch without a view", without(mismatch, "view")),
        ("view mismatch with identity only", with_(mismatch, view={"identity": identity(412)})),
        ("view mismatch with a gap in its segments", reading("view_mismatch", tokyo, partial, view=mismatch["view"])),
        ("view mismatch with no segments", reading("view_mismatch", tokyo, [], view=mismatch["view"])),
        ("a stored match flag", with_(ok, view=view(dict(identity(900), matches=True)))),
        ("a measured aim without its offsets", with_(ok, view=view(aim_={k: v for k, v in aimed().items() if k != "tx"}))),
        ("an unmeasured aim with offsets", with_(moved, view=view(aim_=dict(unmeasured, tx=0)))),
        ("an aim offset not an integer", with_(ok, view=view(aim_=aimed(roll=1.5)))),
        ("an aim tolerance negative", with_(moved, view=view(aim_=dict(unmeasured, maxShift=-1)))),
        ("no source", without(ok, "source")),
        ("source not a locator", with_(ok, source={"platform": "youtube", "id": "ErHJBXTmm2"})),
        ("source in text form", with_(ok, source="youtube:ErHJBXTmm2Q")),
        ("evidence root does not match segments", with_(ok, evidenceRoot=evidence_root([]).hex())),
        ("evidence root over shifted times", with_(ok, evidenceRoot=evidence_root([(sq, pdt + 1, 5000, h) for sq, pdt, h in segs]).hex())),
        ("segments not ascending", with_(ok, segments=list(reversed(ok["segments"])))),
        ("pdt not ascending", with_(missing, segments=[dict(x, pdtMs=start - x["sq"]) for x in missing["segments"]])),
        ("zero duration", first_segment(ok, durMs=0)),
        ("start not a whole second", with_(ok, window={"startMs": start + 1, "lengthMs": 60000})),
        ("event outside the window", with_(ok, metric=lc([events[0], dict(events[1], tMs=60000)]))),
        ("events out of order", with_(ok, metric=lc([events[1], events[0]]))),
        ("bad direction", with_(ok, metric=lc([events[0], dict(events[1], dir=0)]))),
        ("engine ort not a version", with_(ok, engine=dict(ok["engine"], ort="x"))),
        ("unknown field", with_(ok, count=2)),
        ("schema 1", with_(ok, schema=1)),
    ]
    for name, r in invalid:
        assert r is not None, name

    # Schema-valid readings checked against the spec they name and the source their round reads:
    # (name, reading, spec name, the round's source, follows?)
    after_first = segs[1:]
    against = [
        ("ok follows tokyo", ok, "tokyo-yasukuni v1", source, True),
        ("view mismatch follows tokyo", mismatch, "tokyo-yasukuni v1", source, True),
        ("view mismatch by aim follows tokyo", moved, "tokyo-yasukuni v1", source, True),
        ("missing segments follows tokyo", missing, "tokyo-yasukuni v1", source, True),
        ("feed down follows tokyo", down, "tokyo-yasukuni v1", source, True),
        ("spec hash of another spec", ok, "another view", source, False),
        ("another stream than the round's", ok, "tokyo-yasukuni v1", rotated, False),
        ("feed down of another stream than the round's", down, "tokyo-yasukuni v1", rotated, False),
        ("model differs", with_(ok, engine=dict(ok["engine"], modelSha256=label_bytes("model").hex())), "tokyo-yasukuni v1", source, False),
        ("ORT differs", with_(ok, engine=dict(ok["engine"], ort="1.31.2")), "tokyo-yasukuni v1", source, False),
        ("ffmpeg series differs", with_(ok, engine=dict(ok["engine"], ffmpeg="9.1.0")), "tokyo-yasukuni v1", source, False),
        ("window length differs", with_(ok, window={"startMs": start, "lengthMs": 30000}, metric=lc(events[:1]), value=1), "tokyo-yasukuni v1", source, False),
        ("class not in the spec", with_(ok, metric=lc([dict(events[0], cls=3), events[1]])), "tokyo-yasukuni v1", source, False),
        ("segments start after the preroll", reading("ok", tokyo, after_first, value=2, view=matching, metric=line), "tokyo-yasukuni v1", source, False),
        ("view mismatch that does not cover the range", reading("view_mismatch", tokyo, after_first, view=mismatch["view"]), "tokyo-yasukuni v1", source, False),
        ("segment outside the tracking range", reading("missing_segments", tokyo, segs + [(4612679, start + 75458, label_bytes("late"))]), "tokyo-yasukuni v1", source, False),
        ("identity threshold differs from the spec", with_(ok, view=view(dict(identity(900), threshold=600))), "tokyo-yasukuni v1", source, False),
        ("aim maxShift differs from the spec", with_(ok, view=view(aim_=dict(aimed(), maxShift=3))), "tokyo-yasukuni v1", source, False),
        ("aim maxScale differs from the spec", with_(moved, view=view(aim_=dict(unmeasured, maxScale=40))), "tokyo-yasukuni v1", source, False),
        ("aim maxRoll differs from the spec", with_(mismatch, view=view(identity(412), dict(aimed(), maxRoll=35))), "tokyo-yasukuni v1", source, False),
    ]
    for name, r, _, _, _ in against:
        if r["status"] == "ok":
            assert view_matches(r["view"]), name
        if r["status"] == "view_mismatch":
            assert not view_matches(r["view"]), name
    return {
        "tag": READING_TAG.decode(),
        "valid": valid,
        "invalid": [{"name": n, "reading": r} for n, r in invalid],
        "againstSpec": [{"name": n, "reading": r, "spec": sp, "source": src, "follows": f} for n, r, sp, src, f in against],
    }


# --- Source locator ----------------------------------------------------------------------------------------------------
# Which stream a feed watches, kept out of the spec. Three forms of one value:
#   binary  platform:u8 || id_len:u8 || id[32], the id's bytes then zeros (34 bytes, fixed)
#   text    "<platform name>:<id>"
#   JSON    {"platform": "<platform name>", "id": "<id>"}
# A refusal names the first check that fails, in this order:
#   binary  length (not 34 bytes), platform (unknown code), idLength (id_len above 32), padding (a non-zero byte after
#           id_len), then the id
#   text    separator (no ":"), platform (unknown name; split at the first ":"), then the id
#   JSON    shape (not an object of exactly the string fields platform and id), platform (unknown name), then the id
#   the id  idChar (a character outside the platform's alphabet), then idLength (not the platform's length)

SOURCE_LEN = 34
SOURCE_ID_CAPACITY = 32
PLATFORMS = [
    {"name": "youtube", "code": 1, "idLength": 11,
     "alphabet": "-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz"},
]


class SourceRefused(Exception):
    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


def source_platform(key, value):
    for p in PLATFORMS:
        if p[key] == value:
            return p
    raise SourceRefused("platform")


def source_check_id(platform, ident: str):
    if any(c not in platform["alphabet"] for c in ident):
        raise SourceRefused("idChar")
    if len(ident) != platform["idLength"]:
        raise SourceRefused("idLength")


def source_from_bytes(b: bytes):
    if len(b) != SOURCE_LEN:
        raise SourceRefused("length")
    platform = source_platform("code", b[0])
    n = b[1]
    if n > SOURCE_ID_CAPACITY:
        raise SourceRefused("idLength")
    if any(b[2 + n:]):
        raise SourceRefused("padding")
    ident = b[2:2 + n].decode("latin-1")  # one character per byte; bytes above 0x7f are in no alphabet
    source_check_id(platform, ident)
    return platform["name"], ident


def source_from_text(text: str):
    if ":" not in text:
        raise SourceRefused("separator")
    name, _, ident = text.partition(":")
    platform = source_platform("name", name)
    source_check_id(platform, ident)
    return name, ident


def source_from_json(value):
    if not (isinstance(value, dict) and set(value) == {"platform", "id"}
            and isinstance(value["platform"], str) and isinstance(value["id"], str)):
        raise SourceRefused("shape")
    source_check_id(source_platform("name", value["platform"]), value["id"])
    return value["platform"], value["id"]


def source_to_bytes(name, ident):
    raw = ident.encode("ascii")
    return bytes([source_platform("name", name)["code"], len(raw)]) + raw + bytes(SOURCE_ID_CAPACITY - len(raw))


def source_vectors():
    tokyo = "ErHJBXTmm2Q"
    valid = []
    for name, ident in [
        ("tokyo yasukuni", tokyo),
        ("jackson hole before rotation", "DoUOrTJbIu4"),
        ("jackson hole after rotation", "3MUS7A8OTXo"),
        ("every symbol class", "a-_Z09zA9_-"),
        ("all hyphens", "-" * 11),
    ]:
        b, text, obj = source_to_bytes("youtube", ident), f"youtube:{ident}", {"platform": "youtube", "id": ident}
        assert source_from_bytes(b) == source_from_text(text) == source_from_json(obj) == ("youtube", ident)
        valid.append({"name": name, "bytes": b.hex(), "text": text, "json": obj, "canonical": jcs(obj)})

    good = source_to_bytes("youtube", tokyo)

    def at(i, v, base=good):
        return base[:i] + bytes([v]) + base[i + 1:]

    def raw(code, ident: bytes, id_len=None):
        n = len(ident) if id_len is None else id_len
        return bytes([code, n]) + ident + bytes(SOURCE_ID_CAPACITY - len(ident))

    invalid_bytes = [
        ("empty", b"", "length"),
        ("33 bytes", good[:-1], "length"),
        ("35 bytes", good + b"\0", "length"),
        ("platform 0", at(0, 0), "platform"),
        ("platform 2", at(0, 2), "platform"),
        ("platform 255", at(0, 255), "platform"),
        ("id_len 0", raw(1, b""), "idLength"),
        ("id_len 10", raw(1, tokyo[:10].encode()), "idLength"),
        ("id_len 12", raw(1, (tokyo + "A").encode()), "idLength"),
        ("id_len 32", raw(1, b"A" * 32), "idLength"),
        ("id_len 33", raw(1, tokyo.encode(), 33), "idLength"),
        ("id_len 255", raw(1, tokyo.encode(), 255), "idLength"),
        ("id_len 10 over an 11-byte id", raw(1, tokyo.encode(), 10), "padding"),
        ("non-zero byte right after the id", at(2 + 11, 0x41), "padding"),
        ("non-zero last byte", at(SOURCE_LEN - 1, 1), "padding"),
        ("zero byte inside the id", at(2 + 5, 0), "idChar"),
        ("dot", at(2, ord(".")), "idChar"),
        ("plus (standard base64)", at(2, ord("+")), "idChar"),
        ("slash (standard base64)", at(2, ord("/")), "idChar"),
        ("space", at(12, ord(" ")), "idChar"),
        ("byte 0xc3", at(2, 0xC3), "idChar"),
        ("byte 0xff", at(2, 0xFF), "idChar"),
        # Inputs with two defects: the first check in the order above names the refusal.
        ("33 bytes with platform 0", at(0, 0)[:-1], "length"),
        ("platform 0 with id_len 33", raw(0, tokyo.encode(), 33), "platform"),
        ("platform 255 with id_len 255", raw(255, tokyo.encode(), 255), "platform"),
        ("platform 0 with non-zero padding", at(0, 0, at(SOURCE_LEN - 1, 1)), "platform"),
        ("id_len 33 with a bad id byte", raw(1, b"." + tokyo.encode()[1:], 33), "idLength"),
        ("bad id byte and non-zero padding", at(2, ord("."), at(SOURCE_LEN - 1, 1)), "padding"),
        ("id_len 12 with a bad id byte", raw(1, (tokyo + ".").encode()), "idChar"),
    ]
    invalid_text = [
        ("empty", "", "separator"),
        ("bare id", tokyo, "separator"),
        ("no platform", f":{tokyo}", "platform"),
        ("platform not lowercase", f"YouTube:{tokyo}", "platform"),
        ("platform code", f"1:{tokyo}", "platform"),
        ("unknown platform", f"twitch:{tokyo}", "platform"),
        ("leading space", f" youtube:{tokyo}", "platform"),
        ("empty id", "youtube:", "idLength"),
        ("10 characters", f"youtube:{tokyo[:10]}", "idLength"),
        ("12 characters", f"youtube:{tokyo}A", "idLength"),
        ("space before the id", f"youtube: {tokyo}", "idChar"),
        ("trailing newline", f"youtube:{tokyo}\n", "idChar"),
        ("second separator", f"youtube:{tokyo}:x", "idChar"),
        ("a url", f"youtube:https://youtu.be/{tokyo}", "idChar"),
        ("non-ASCII letter", "youtube:ÉrHJBXTmm2Q", "idChar"),
        ("astral character", "youtube:\U0001F600HJBXTmm2Q", "idChar"),
        ("unknown platform with a bad id", "twitch:bad!", "platform"),
        ("unknown platform with an empty id", "twitch:", "platform"),
        ("platform named like an inherited property", f"constructor:{tokyo}", "platform"),
        ("platform named like the prototype", f"__proto__:{tokyo}", "platform"),
    ]
    tokyo_json = {"platform": "youtube", "id": tokyo}
    invalid_json = [
        ("unknown field", dict(tokyo_json, video=tokyo), "shape"),
        ("no id", {"platform": "youtube"}, "shape"),
        ("no platform", {"id": tokyo}, "shape"),
        ("platform code", {"platform": 1, "id": tokyo}, "shape"),
        ("id not a string", {"platform": "youtube", "id": 12345678901}, "shape"),
        ("text form", f"youtube:{tokyo}", "shape"),
        ("null", None, "shape"),
        ("unknown platform and a bad id type", {"platform": "twitch", "id": 1}, "shape"),
        ("platform not lowercase", {"platform": "YouTube", "id": tokyo}, "platform"),
        ("unknown platform", {"platform": "twitch", "id": tokyo}, "platform"),
        ("unknown platform with a bad id", {"platform": "twitch", "id": "bad!"}, "platform"),
        ("platform named like an inherited property", {"platform": "constructor", "id": tokyo}, "platform"),
        ("platform named like the prototype", {"platform": "__proto__", "id": tokyo}, "platform"),
        ("10 characters", {"platform": "youtube", "id": tokyo[:10]}, "idLength"),
        ("bad character", {"platform": "youtube", "id": tokyo[:10] + "."}, "idChar"),
        ("12 characters with a bad one", {"platform": "youtube", "id": tokyo + "."}, "idChar"),
    ]

    def refusal(f, x):
        try:
            f(x)
        except SourceRefused as e:
            return e.reason
        raise AssertionError(f"accepted {x!r}")

    for name, b, reason in invalid_bytes:
        assert refusal(source_from_bytes, b) == reason, name
    for name, t, reason in invalid_text:
        assert refusal(source_from_text, t) == reason, name
    for name, j, reason in invalid_json:
        assert refusal(source_from_json, j) == reason, name
    return {
        "length": SOURCE_LEN,
        "idCapacity": SOURCE_ID_CAPACITY,
        "platforms": PLATFORMS,
        "valid": valid,
        "invalidBytes": [{"name": n, "bytes": b.hex(), "reason": r} for n, b, r in invalid_bytes],
        "invalidText": [{"name": n, "text": t, "reason": r} for n, t, r in invalid_text],
        "invalidJson": [{"name": n, "json": j, "reason": r} for n, j, r in invalid_json],
    }


# --- Stored specs --------------------------------------------------------------------------------------------------------
# Every spec file the repository holds (the registered ones in specs/, the test fixtures in packages/engine/test/specs/)
# is canonical JCS stored under its hash, and every blob is stored as <sha256>.bin. Superseded specs too: they are
# unreadable by today's schema, but their bytes are still what was registered. The schema is TypeScript's (decodeSpec).

SPEC_DIRS = [HERE.parent / "specs", HERE.parent / "packages/engine/test/specs"]


def check_stored_specs():
    problems = []
    for d in SPEC_DIRS:
        for path in sorted(d.glob("*.json")):
            if path.name == "lock.json":
                continue
            b = path.read_bytes()
            if path.name != sha256(SPEC_TAG, b).hex() + ".json":
                problems.append(f"{path}: not named by its hash")
            try:
                canonical = jcs(json.loads(b.decode("utf-8"))).encode() == b
            except (ValueError, UnicodeDecodeError):
                canonical = False
            if not canonical:
                problems.append(f"{path}: not canonical JCS")
        for path in sorted((d / "blobs").glob("*")):
            if path.name.startswith("."):
                continue
            if path.name != sha256(path.read_bytes()).hex() + ".bin":
                problems.append(f"{path}: a blob not named <sha256>.bin")
    return problems


# --- Main ----------------------------------------------------------------------------------------------------------------

def main():
    # Input, not output: the real S1 window's segment list (see README.md for its provenance).
    real_window = json.loads((HERE / "evidence-tokyo-2244.json").read_text())
    spec = spec_vectors()
    files = {
        "jcs.json": jcs_vectors(),
        "spec_hash.json": spec,
        "status.json": status_vectors(),
        "commitment.json": commitment_vectors(),
        "mpegts.json": mpegts_vectors(),
        "evidence.json": evidence_vectors(real_window),
        "reading.json": reading_vectors({v["name"]: v["hash"] for v in spec["valid"]}),
        "source.json": source_vectors(),
    }
    check = "--check" in sys.argv[1:]
    stale = []
    for name, data in files.items():
        text = json.dumps(data, indent=2, ensure_ascii=False) + "\n"
        path = HERE / name
        if check:
            if not path.exists() or path.read_text() != text:
                stale.append(name)
        else:
            path.write_text(text)
    if stale:
        sys.exit(f"vectors out of date: {', '.join(stale)}")
    problems = check_stored_specs()
    if problems:
        sys.exit("stored specs:\n" + "\n".join(problems))
    print("vectors " + ("match the reference" if check else "written"))


if __name__ == "__main__":
    main()
