//! The shared golden vectors in `vectors/` (written by vectors/reference.py, an independent implementation).
//! packages/core runs the same files. Rust has no JCS, reading or MPEG-TS code before the Rust engine port, so it
//! checks the layouts it implements: status table, commitment, evidence root, spec hash, source locator (binary and
//! text forms), LMSR snapshot.

use parallax_core::commitment::{self, Reveal, COMMIT_TAG, PREIMAGE_LEN};
use parallax_core::evidence::{evidence_root, EvidenceError, Segment, EVIDENCE_TAG};
use parallax_core::lmsr::{buy_cost, initial_q, prices_q48, sell_payout};
use parallax_core::source::{Platform, SourceError, SourceLocator, SOURCE_ID_CAPACITY, SOURCE_LEN};
use parallax_core::spec::{spec_hash, SPEC_TAG};
use parallax_core::status::ReadingStatus;
use serde_json::Value;
use std::path::PathBuf;

fn vectors(name: &str) -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../vectors").join(name);
    serde_json::from_str(&std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))).unwrap()
}

fn s(v: &Value) -> &str {
    v.as_str().unwrap_or_else(|| panic!("expected string, got {v}"))
}

fn b32(v: &Value) -> [u8; 32] {
    hex::decode(s(v)).unwrap().try_into().expect("32 bytes")
}

fn int<T: std::str::FromStr>(v: &Value) -> T
where
    T::Err: std::fmt::Debug,
{
    s(v).parse().unwrap()
}

fn status_named(name: &str) -> ReadingStatus {
    *ReadingStatus::ALL.iter().find(|st| st.name() == name).unwrap_or_else(|| panic!("unknown status {name}"))
}

#[test]
fn status_table() {
    let v = vectors("status.json");
    let table = v["statuses"].as_array().unwrap();
    assert_eq!(table.len(), ReadingStatus::ALL.len());
    for entry in table {
        let code = entry["code"].as_u64().unwrap() as u8;
        let st = ReadingStatus::try_from(code).unwrap();
        assert_eq!(st.name(), s(&entry["name"]));
        assert_eq!(st.code(), code);
        assert_eq!(st.is_footage_derived(), entry["footageDerived"].as_bool().unwrap());
    }
    assert!(ReadingStatus::try_from(table.len() as u8).is_err());
}

#[test]
fn commitments() {
    let v = vectors("commitment.json");
    assert_eq!(COMMIT_TAG, s(&v["tag"]).as_bytes());
    assert_eq!(PREIMAGE_LEN as u64, v["preimageLength"].as_u64().unwrap());
    for c in v["valid"].as_array().unwrap() {
        let reveal = Reveal::new(int(&c["value"]), b32(&c["evidenceRoot"]), status_named(s(&c["status"]))).unwrap();
        let (round, verifier, salt) = (b32(&c["round"]), b32(&c["verifier"]), b32(&c["salt"]));
        assert_eq!(
            hex::encode(commitment::preimage(&round, &verifier, &reveal, &salt)),
            s(&c["preimage"]),
            "{}",
            c["name"]
        );
        assert_eq!(
            hex::encode(commitment::commitment(&round, &verifier, &reveal, &salt)),
            s(&c["commitment"]),
            "{}",
            c["name"]
        );
    }
    for c in v["invalidReveal"].as_array().unwrap() {
        assert!(Reveal::new(int(&c["value"]), [0; 32], status_named(s(&c["status"]))).is_err(), "{}", c["name"]);
    }
}

fn segments(list: &Value) -> Vec<Segment> {
    list.as_array()
        .unwrap()
        .iter()
        .map(|x| Segment {
            sq: int(&x["sq"]),
            pdt_ms: int(&x["pdtMs"]),
            dur_ms: int(&x["durMs"]),
            payload_hash: b32(&x["payloadHash"]),
        })
        .collect()
}

#[test]
fn evidence_roots() {
    let v = vectors("evidence.json");
    assert_eq!(EVIDENCE_TAG, s(&v["tag"]).as_bytes());
    for c in v["valid"].as_array().unwrap() {
        assert_eq!(hex::encode(evidence_root(&segments(&c["segments"])).unwrap()), s(&c["root"]), "{}", c["name"]);
    }
    for c in v["reject"].as_array().unwrap() {
        assert_eq!(
            evidence_root(&segments(&c["segments"])),
            Err(EvidenceError::NotAscending { index: 1 }),
            "{}",
            c["name"]
        );
    }
}

#[test]
fn spec_hashes() {
    let v = vectors("spec_hash.json");
    assert_eq!(SPEC_TAG, s(&v["tag"]).as_bytes());
    for c in v["valid"].as_array().unwrap() {
        assert_eq!(hex::encode(spec_hash(s(&c["canonical"]).as_bytes())), s(&c["hash"]), "{}", c["name"]);
    }
}

/// The vectors' name for a refusal.
fn reason(e: SourceError) -> &'static str {
    match e {
        SourceError::Length { .. } => "length",
        SourceError::NoSeparator => "separator",
        SourceError::UnknownPlatform => "platform",
        SourceError::IdLength { .. } => "idLength",
        SourceError::Padding { .. } => "padding",
        SourceError::IdChar { .. } => "idChar",
    }
}

#[test]
fn source_locators() {
    let v = vectors("source.json");
    assert_eq!(SOURCE_LEN as u64, v["length"].as_u64().unwrap());
    assert_eq!(SOURCE_ID_CAPACITY as u64, v["idCapacity"].as_u64().unwrap());
    let table = v["platforms"].as_array().unwrap();
    assert_eq!(table.len(), Platform::ALL.len());
    for entry in table {
        let p = Platform::from_code(entry["code"].as_u64().unwrap() as u8).unwrap();
        assert_eq!(Platform::from_name(s(&entry["name"])), Some(p));
        assert_eq!(p.id_len() as u64, entry["idLength"].as_u64().unwrap());
        let alphabet = s(&entry["alphabet"]).as_bytes();
        for b in 0..=u8::MAX {
            assert_eq!(p.allows(b), alphabet.contains(&b), "{} byte {b:#04x}", p.name());
        }
    }
    let list = |key: &str| {
        let cases = v[key].as_array().unwrap_or_else(|| panic!("{key} is not a list"));
        assert!(!cases.is_empty(), "{key} is empty");
        cases
    };
    let (valid, invalid_bytes, invalid_text) = (list("valid"), list("invalidBytes"), list("invalidText"));
    let mut checked = [0usize; 3];
    for c in valid {
        let bytes = hex::decode(s(&c["bytes"])).unwrap();
        let from_bytes = SourceLocator::decode(&bytes).unwrap();
        let from_text = SourceLocator::parse(s(&c["text"])).unwrap();
        assert_eq!(from_bytes, from_text, "{}", c["name"]);
        assert_eq!(from_bytes.platform().name(), s(&c["json"]["platform"]), "{}", c["name"]);
        assert_eq!(from_bytes.id_bytes(), s(&c["json"]["id"]).as_bytes(), "{}", c["name"]);
        assert_eq!(from_text.encode().as_slice(), bytes.as_slice(), "{}", c["name"]);
        assert_eq!(from_bytes.to_string(), s(&c["text"]), "{}", c["name"]);
        let parts =
            SourceLocator::from_parts(from_bytes.platform().code(), from_bytes.id_len(), *from_bytes.id_field())
                .unwrap();
        assert_eq!(parts, from_bytes, "{}", c["name"]);
        checked[0] += 1;
    }
    for c in invalid_bytes {
        let err = SourceLocator::decode(&hex::decode(s(&c["bytes"])).unwrap()).unwrap_err();
        assert_eq!(reason(err), s(&c["reason"]), "{}: {err:?}", c["name"]);
        checked[1] += 1;
    }
    for c in invalid_text {
        let err = s(&c["text"]).parse::<SourceLocator>().unwrap_err();
        assert_eq!(reason(err), s(&c["reason"]), "{}: {err:?}", c["name"]);
        checked[2] += 1;
    }
    assert_eq!(checked, [valid.len(), invalid_bytes.len(), invalid_text.len()]);
}

#[test]
fn lmsr_snapshot() {
    let v = vectors("lmsr.json");
    for c in v["cases"].as_array().unwrap() {
        let b: u64 = int(&c["b"]);
        let probs: Vec<u16> = c["probsBps"].as_array().unwrap().iter().map(|p| p.as_u64().unwrap() as u16).collect();
        let n = probs.len();
        let q = initial_q(b, &probs);
        let want_q: Vec<u64> = c["initialQ"].as_array().unwrap().iter().map(int).collect();
        assert_eq!(&q[..n], &want_q[..]);
        let want_p: Vec<i128> = c["pricesQ48"].as_array().unwrap().iter().map(int).collect();
        assert_eq!(&prices_q48(b, &q[..n])[..n], &want_p[..]);
        for t in c["trades"].as_array().unwrap() {
            let o = t["outcome"].as_u64().unwrap() as usize;
            let shares: u64 = int(&t["shares"]);
            assert_eq!(buy_cost(b, &q[..n], o, shares), int::<u64>(&t["buyCost"]));
            let mut after = q[..n].to_vec();
            after[o] += shares;
            assert_eq!(sell_payout(b, &after, o, shares), int::<u64>(&t["sellPayoutAfterBuy"]));
        }
    }
}
