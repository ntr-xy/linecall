//! Writes vectors/lmsr.json: a snapshot of the Q48 LMSR outputs. Unlike the other vectors (see vectors/reference.py)
//! fixed-point results have no independent source, so this locks the implementation against accidental change; the
//! accuracy bounds themselves are tested in src/lmsr.rs.
//!
//!     cargo run -p parallax-core --example lmsr_snapshot > vectors/lmsr.json

use parallax_core::lmsr::{buy_cost, initial_q, prices_q48, sell_payout};

fn list<T: ToString>(xs: &[T]) -> String {
    xs.iter().map(|x| format!("\"{}\"", x.to_string())).collect::<Vec<_>>().join(", ")
}

fn main() {
    let markets: [(u64, &[u16]); 4] = [
        (100_000_000, &[5000, 5000]),
        (50_000_000, &[3000, 4000, 2000, 1000]),
        (100_000_000, &[500, 1000, 2000, 2500, 2000, 1000, 600, 400]),
        (1_000_000, &[1250; 8]),
    ];
    let trades: [(usize, u64); 4] = [(0, 1), (1, 7_000_000), (0, 500_000_000), (1, 3_000_000_000)];

    let mut cases = Vec::new();
    for (b, probs) in markets {
        let n = probs.len();
        let q = initial_q(b, probs);
        let q = &q[..n];
        let prices = &prices_q48(b, q)[..n];
        let mut ts = Vec::new();
        for (o, shares) in trades {
            let o = o % n;
            let cost = buy_cost(b, q, o, shares);
            let mut after = q.to_vec();
            after[o] += shares;
            let payout = sell_payout(b, &after, o, shares);
            ts.push(format!(
                "        {{ \"outcome\": {o}, \"shares\": \"{shares}\", \"buyCost\": \"{cost}\", \"sellPayoutAfterBuy\": \"{payout}\" }}"
            ));
        }
        cases.push(format!(
            "    {{\n      \"b\": \"{b}\",\n      \"probsBps\": [{}],\n      \"initialQ\": [{}],\n      \"pricesQ48\": [{}],\n      \"trades\": [\n{}\n      ]\n    }}",
            probs.iter().map(|p| p.to_string()).collect::<Vec<_>>().join(", "),
            list(q),
            list(prices),
            ts.join(",\n")
        ));
    }
    println!("{{\n  \"format\": \"Q48 fixed point; amounts in collateral base units; integers as decimal strings\",\n  \"cases\": [\n{}\n  ]\n}}", cases.join(",\n"));
}
