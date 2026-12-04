#!/usr/bin/env python3 -I
"""Reference implementation that writes the golden vectors in this directory.

A third, independent implementation (Python standard library only) of every layout that crates/parallax-core (Rust)
and packages/core (TypeScript) share. Both test suites compare against the JSON written here; neither generates
vectors from itself. lmsr.json is the exception: it is a snapshot of the Rust implementation
(crates/parallax-core/examples/lmsr_snapshot.rs), since fixed-point outputs have no independent source.

    python3 -I vectors/reference.py           # rewrite the vectors
    python3 -I vectors/reference.py --check   # fail if any vector file differs from what this script produces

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

# Tokyo Yasukuni-dori, the spike S2 recipe in the v1 schema (YOLOX-m at 640x640, the model every spike count used).
TOKYO_SPEC = {
    "schema": 1,
    "source": {
        "platform": "youtube",
        "video": "ErHJBXTmm2Q",
        "rung": {"width": 1280, "height": 720, "fps": 30, "codec": "avc1.4d401f"},
    },
    "window": {"lengthS": 60, "prerollS": 5, "postrollS": 5},
    "decode": {"ffmpeg": "9.0", "scaler": "bilinear", "scalerFlags": ["accurate_rnd", "bitexact"], "sampleEvery": 3},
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
        "tracker": {"iouMin": 200, "maxAgeSamples": 4},
    },
    "view": {"kind": "none"},
}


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
        {"name": "sobel view", "canonical": jcs(with_change(["view"], {
            "kind": "sobel_orientation_v1", "mask": label_bytes("mask").hex(), "reference": label_bytes("ref").hex(),
            "threshold": 700})), "hash": None},
    ]
    for v in valid:
        v["hash"] = sha256(SPEC_TAG, v["canonical"].encode()).hex()
    # Schema violations (canonical JSON, wrong content): decodeSpec must refuse them.
    invalid = [
        ("unknown top-level field", dict(TOKYO_SPEC, consensus={"quorum": 2})),
        ("unknown nested field", with_change(["decode", "cpuflags"], "0")),
        ("raw filter text instead of a scaler", with_change(["decode", "scaler"], "bilinear,metadata=mode=print")),
        ("unknown scaler flag", with_change(["decode", "scalerFlags"], ["accurate_rnd", "print_info"])),
        ("scaler flags not sorted", with_change(["decode", "scalerFlags"], ["bitexact", "accurate_rnd"])),
        ("duplicate scaler flag", with_change(["decode", "scalerFlags"], ["bitexact", "bitexact"])),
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
        ("view none with extra field", with_change(["view"], {"kind": "none", "threshold": 700})),
        ("uppercase model hash", with_change(["detector", "sha256"], TOKYO_SPEC["detector"]["sha256"].upper())),
    ]
    return {
        "tag": SPEC_TAG.decode(),
        "valid": valid,
        "invalid": [{"name": n, "canonical": jcs(s)} for n, s in invalid],
        "notCanonical": [{"name": "pretty-printed tokyo", "text": json.dumps(TOKYO_SPEC, indent=2)}],
    }


# --- Status ------------------------------------------------------------------------------------------------------------

STATUS = [("ok", 0), ("view_mismatch", 1), ("missing_segments", 2), ("feed_down", 3)]
STATUS_CODE = dict(STATUS)


def status_vectors():
    return {"statuses": [{"name": n, "code": c} for n, c in STATUS]}


# --- Commitment ------------------------------------------------------------------------------------------------------

COMMIT_TAG = b"parallax/commit/v1\n"


def commitment_vectors():
    cases = [
        ("ok count", 57, "ok"),
        ("ok zero", 0, "ok"),
        ("ok u64 max", 2**64 - 1, "ok"),
        ("view mismatch", 0, "view_mismatch"),
        ("missing segments", 0, "missing_segments"),
        ("feed down", 0, "feed_down"),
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
    invalid = [{"name": f"{s} with a value", "value": "1", "status": s} for s, _ in STATUS[1:]]
    return {"tag": COMMIT_TAG.decode(), "preimageLength": 156, "valid": out, "invalidReveal": invalid}


# --- MPEG-TS video payload -------------------------------------------------------------------------------------------

def video_payload(ts: bytes) -> bytes:
    """Concatenated PES payloads of the single H.264 stream. Written independently of the TypeScript demuxer."""
    assert len(ts) % 188 == 0 and ts
    packets = [ts[i:i + 188] for i in range(0, len(ts), 188)]

    def header(p):
        assert p[0] == 0x47
        pid = ((p[1] & 0x1F) << 8) | p[2]
        afc = (p[3] >> 4) & 3
        start = 5 + p[4] if afc & 2 else 4
        return pid, bool(p[1] & 0x40), p[3] & 0x0F, (p[start:] if afc & 1 else None)

    def psi(payload, table_id):
        sec = payload[1 + payload[0]:]
        assert sec[0] == table_id
        return sec[:3 + (((sec[1] & 0x0F) << 8) | sec[2])]

    pat = psi(header(packets[0])[3], 0)
    pmt_pid = next(((pat[i + 2] & 0x1F) << 8) | pat[i + 3] for i in range(8, len(pat) - 4, 4) if pat[i] | pat[i + 1])
    pmt = next(psi(pl, 2) for pid, pusi, _, pl in map(header, packets) if pid == pmt_pid and pusi)
    i, video = 12 + (((pmt[10] & 0x0F) << 8) | pmt[11]), []
    while i < len(pmt) - 4:
        if pmt[i] == 0x1B:
            video.append(((pmt[i + 1] & 0x1F) << 8) | pmt[i + 2])
        i += 5 + (((pmt[i + 3] & 0x0F) << 8) | pmt[i + 4])
    assert len(video) == 1
    out, cc = bytearray(), None
    for pid, pusi, c, payload in map(header, packets):
        if pid != video[0] or payload is None:
            continue
        assert cc is None or c == (cc + 1) % 16, "continuity"
        cc = c
        if pusi:
            assert payload[:3] == b"\x00\x00\x01"
            payload = payload[9 + payload[8]:]
        out += payload
    return bytes(out)


def mpegts_vectors():
    fixtures = []
    for f in sorted((HERE / "mpegts").glob("*.mpegts")):
        ts = f.read_bytes()
        fixtures.append({"file": f"mpegts/{f.name}", "sha256": sha256(ts).hex(), "payloadSha256": sha256(video_payload(ts)).hex()})
    base = "mpegts/tokyo-4612030-itag95-muxed.mpegts"
    pat = (HERE / base).read_bytes()[:188]
    afc = (pat[3] >> 4) & 3
    sec = (5 + pat[4] if afc & 2 else 4) + 1 + pat[5 + pat[4] if afc & 2 else 4]  # skip adaptation field, pointer
    pat_crc_last = sec + 3 + (((pat[sec + 1] & 0x0F) << 8) | pat[sec + 2]) - 1
    stuffing = 6  # inside packet 0's adaptation field (the PAT packet carries 166 bytes of stuffing)
    assert afc == 3 and pat[4] > stuffing and pat[stuffing] == 0xFF
    # Damaged copies of a valid fixture; every one must be rejected. Packet indexes refer to the base file:
    # 0 = PAT, 1 = PMT, 2 = first video packet (a PES start), 3 = next video packet.
    reject = [
        {"name": "empty", "base": base, "mutation": {"kind": "truncate", "length": 0}},
        {"name": "partial packet", "base": base, "mutation": {"kind": "truncate", "length": 188 * 10 + 100}},
        {"name": "bad sync byte", "base": base, "mutation": {"kind": "xor_byte", "offset": 188 * 5, "mask": 0x01}},
        {"name": "lost video packet", "base": base, "mutation": {"kind": "drop_packet", "index": 3}},
        {"name": "PAT CRC corrupted", "base": base, "mutation": {"kind": "xor_byte", "offset": pat_crc_last, "mask": 0xFF}},
        {"name": "no PAT", "base": base, "mutation": {"kind": "drop_packet", "index": 0}},
        {"name": "no PMT", "base": base, "mutation": {"kind": "drop_packet", "index": 1}},
        {"name": "payload before first PES start", "base": base, "mutation": {"kind": "drop_packet", "index": 2}},
        {"name": "transport error", "base": base, "mutation": {"kind": "xor_byte", "offset": 188 * 3 + 1, "mask": 0x80}},
        {"name": "scrambled", "base": base, "mutation": {"kind": "xor_byte", "offset": 188 * 3 + 3, "mask": 0x80}},
    ]
    a, b = fixtures
    assert a["payloadSha256"] == b["payloadSha256"], "muxed and video-only fixtures must share their video payload"
    # Damaged copies whose video payload must be unchanged: these bytes are not evidence.
    same = [
        {"name": "adaptation-field stuffing changed", "base": base, "mutation": {"kind": "xor_byte", "offset": stuffing, "mask": 0x0F}},
    ]
    return {"fixtures": fixtures, "reject": reject, "samePayload": same}


# --- Evidence root -----------------------------------------------------------------------------------------------------

EVIDENCE_TAG = b"parallax/evidence/v1\n"


def evidence_root(segments) -> bytes:
    sqs = [s for s, _ in segments]
    assert all(x < y for x, y in zip(sqs, sqs[1:]))
    return sha256(EVIDENCE_TAG, *(struct.pack("<Q", sq) + h for sq, h in segments))


def evidence_vectors(real_window):
    synthetic = [
        ("empty window", []),
        ("one segment", [(4612030, label_bytes("payload 0"))]),
        ("three segments", [(10, label_bytes("payload a")), (11, label_bytes("payload b")), (13, label_bytes("payload c"))]),
        ("largest sq a JSON reading can carry (2^53 - 1)", [(2**53 - 1, label_bytes("payload big"))]),
    ]
    valid = [{"name": n, "segments": [{"sq": str(sq), "payloadHash": h.hex()} for sq, h in segs],
              "root": evidence_root(segs).hex()} for n, segs in synthetic]
    valid.append({"name": "tokyo 2026-12-03T22:44:00Z (S1 sessions A, B, C)",
                  "segments": [{"sq": str(sq), "payloadHash": h} for sq, h in real_window["segments"]],
                  "root": evidence_root([(sq, bytes.fromhex(h)) for sq, h in real_window["segments"]]).hex()})
    reject = [
        {"name": "descending", "segments": [{"sq": "11", "payloadHash": label_bytes("x").hex()}, {"sq": "10", "payloadHash": label_bytes("y").hex()}]},
        {"name": "duplicate sq", "segments": [{"sq": "10", "payloadHash": label_bytes("x").hex()}, {"sq": "10", "payloadHash": label_bytes("x").hex()}]},
    ]
    return {"tag": EVIDENCE_TAG.decode(), "valid": valid, "reject": reject}


# --- Reading -----------------------------------------------------------------------------------------------------------

READING_TAG = b"parallax/reading/v1\n"


def reading_vectors(spec_hash: str):
    segs = [(4612664 + i, label_bytes(f"reading payload {i}")) for i in range(3)]
    base = {
        "schema": 1,
        "specHash": spec_hash,
        "window": {"startMs": 1796341020000, "lengthMs": 60000},
        "segments": [{"sq": sq, "pdtMs": 1796341015000 + 5000 * i, "payloadHash": h.hex()} for i, (sq, h) in enumerate(segs)],
        "evidenceRoot": evidence_root(segs).hex(),
        "engine": {"version": "0.1.0", "ort": "1.31.1", "ffmpeg": "9.0.2", "modelSha256": TOKYO_SPEC["detector"]["sha256"]},
    }
    ok = dict(base, status="ok", value=2, view={"kind": "none"}, metric={"kind": "line_crossing", "events": [
        {"tMs": 412, "track": 7, "dir": 1, "cls": 2}, {"tMs": 59300, "track": 31, "dir": -1, "cls": 7}]})
    mismatch = dict(base, status="view_mismatch", view={"kind": "sobel_orientation_v1", "score": 412, "threshold": 700})
    empty_root = evidence_root([]).hex()
    down = dict(base, status="feed_down", segments=[], evidenceRoot=empty_root)
    valid = []
    for name, r, value in [("ok", ok, 2), ("view mismatch", mismatch, 0), ("feed down", down, 0)]:
        c = jcs(r).encode()
        valid.append({"name": name, "reading": r, "canonical": c.decode(), "digest": sha256(READING_TAG, c).hex(),
                      "reveal": {"value": str(value), "evidenceRoot": r["evidenceRoot"], "status": r["status"]}})

    def bad(name, r):
        return {"name": name, "reading": r}

    ev = ok["metric"]["events"]
    invalid = [
        bad("value disagrees with events", dict(ok, value=3)),
        bad("failed reading with a value", dict(down, value=0)),
        bad("failed reading with a metric", dict(down, metric=ok["metric"])),
        bad("view mismatch without a sobel view", dict(mismatch, view={"kind": "none"})),
        bad("evidence root does not match segments", dict(ok, evidenceRoot=empty_root)),
        bad("segments not ascending", dict(ok, segments=list(reversed(ok["segments"])))),
        bad("event outside the window", dict(ok, metric={"kind": "line_crossing", "events": [ev[0], dict(ev[1], tMs=60000)]})),
        bad("events out of order", dict(ok, metric={"kind": "line_crossing", "events": [ev[1], ev[0]]})),
        bad("unknown field", dict(ok, count=2)),
        bad("schema 2", dict(ok, schema=2)),
        bad("bad direction", dict(ok, metric={"kind": "line_crossing", "events": [ev[0], dict(ev[1], dir=0)]})),
    ]
    return {"tag": READING_TAG.decode(), "valid": valid, "invalid": invalid}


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
        "reading.json": reading_vectors(spec["valid"][0]["hash"]),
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
    print("vectors " + ("match the reference" if check else "written"))


if __name__ == "__main__":
    main()
