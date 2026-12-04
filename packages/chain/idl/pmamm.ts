/**
 * Program IDL in camelCase format in order to be used in JS/TS.
 *
 * Note that this is only a type helper and is not the actual IDL. The original
 * IDL can be found at `target/idl/pmamm.json`.
 */
export type Pmamm = {
  "address": "7tBzRLqM7uYbix54XXmGxxDYXLXYm4syV1TMUvw3qHBi",
  "metadata": {
    "name": "pmamm",
    "version": "0.1.0",
    "spec": "0.1.0",
    "description": "Parallax pm-AMM adapter: opens pm-AMM markets on oracle rounds and resolves them from the Round account"
  },
  "instructions": [
    {
      "name": "openMarket",
      "docs": [
        "Open a pm-AMM market on an oracle round. `market_id` is pm-AMM's market PDA seed (caller-chosen, so a squatted",
        "id costs only a retry). pm-AMM's `end_ts` is the round's window start, so trading stops when counting starts;",
        "pm-AMM requires it to be more than 300 s away.",
        "",
        "The round's identity (`round`, `feed`, `window_start`) and `initial_price_bps` are arguments until the oracle's",
        "Round and Feed layouts land; then they are read from those accounts and the price comes from the feed's",
        "hour-of-day histogram."
      ],
      "discriminator": [
        116,
        19,
        123,
        75,
        217,
        244,
        69,
        44
      ],
      "accounts": [
        {
          "name": "payer",
          "docs": [
            "Pays the adapter Market's rent and reimburses the authority float for pm-AMM's."
          ],
          "writable": true,
          "signer": true
        },
        {
          "name": "authority",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  116,
                  104,
                  111,
                  114,
                  105,
                  116,
                  121
                ]
              }
            ]
          }
        },
        {
          "name": "market",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  114,
                  107,
                  101,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "pmAmmMarket"
              }
            ]
          }
        },
        {
          "name": "pmAmmMarket",
          "writable": true
        },
        {
          "name": "collateralMint",
          "address": "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ"
        },
        {
          "name": "yesMint",
          "writable": true
        },
        {
          "name": "noMint",
          "writable": true
        },
        {
          "name": "vault",
          "writable": true
        },
        {
          "name": "yesMetadata",
          "writable": true
        },
        {
          "name": "noMetadata",
          "writable": true
        },
        {
          "name": "tokenMetadataProgram"
        },
        {
          "name": "pmAmmProgram",
          "address": "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        },
        {
          "name": "tokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "rent",
          "address": "SysvarRent111111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "marketId",
          "type": "u64"
        },
        {
          "name": "round",
          "type": "pubkey"
        },
        {
          "name": "feed",
          "type": "pubkey"
        },
        {
          "name": "windowStart",
          "type": "i64"
        },
        {
          "name": "threshold",
          "type": "u64"
        },
        {
          "name": "initialPriceBps",
          "type": "u16"
        }
      ]
    },
    {
      "name": "sweepFees",
      "docs": [
        "Move every creator fee held in one of the authority PDA's collateral token accounts to the verifier reward",
        "pool. Permissionless."
      ],
      "discriminator": [
        175,
        225,
        98,
        71,
        118,
        66,
        34,
        148
      ],
      "accounts": [
        {
          "name": "authority",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  116,
                  104,
                  111,
                  114,
                  105,
                  116,
                  121
                ]
              }
            ]
          }
        },
        {
          "name": "feeAccount",
          "docs": [
            "Where swaps paid the creator fee: any collateral token account the PDA owns (pm-AMM accepts any)."
          ],
          "writable": true
        },
        {
          "name": "destination",
          "docs": [
            "The verifier reward pool's collateral account. Not yet bound to the pool: that constraint lands with the",
            "oracle's reward-pool account, and the program is not deployed before it does."
          ],
          "writable": true
        },
        {
          "name": "tokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        }
      ],
      "args": []
    }
  ],
  "accounts": [
    {
      "name": "market",
      "discriminator": [
        219,
        190,
        213,
        55,
        0,
        227,
        198,
        154
      ]
    }
  ],
  "events": [
    {
      "name": "feesSwept",
      "discriminator": [
        96,
        218,
        115,
        136,
        74,
        170,
        202,
        172
      ]
    },
    {
      "name": "marketOpened",
      "discriminator": [
        98,
        146,
        98,
        81,
        117,
        211,
        121,
        211
      ]
    }
  ],
  "errors": [
    {
      "code": 6000,
      "name": "nothingToSweep",
      "msg": "the fee account holds no creator fees"
    }
  ],
  "types": [
    {
      "name": "feesSwept",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "feeAccount",
            "type": "pubkey"
          },
          {
            "name": "destination",
            "type": "pubkey"
          },
          {
            "name": "amount",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "market",
      "docs": [
        "One adapter market: a pm-AMM market whose authority is the adapter PDA, bound to the oracle round it follows.",
        "PDA `[MARKET_SEED, pm_amm_market]`, so the trading side (which knows the pm-AMM market) finds it directly."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "pmAmmMarket",
            "docs": [
              "The pm-AMM market this account controls; its `authority` is the adapter PDA."
            ],
            "type": "pubkey"
          },
          {
            "name": "feed",
            "docs": [
              "The oracle feed whose rounds decide the market."
            ],
            "type": "pubkey"
          },
          {
            "name": "threshold",
            "docs": [
              "K: the market resolves YES iff the verifiers' final value is more than K."
            ],
            "type": "u64"
          },
          {
            "name": "round",
            "docs": [
              "The oracle round the market follows now. Starts at the round it opened on; moves to the feed's next scheduled",
              "round each time the followed one fails."
            ],
            "type": "pubkey"
          },
          {
            "name": "windowStart",
            "docs": [
              "`window_start` of `round` (unix seconds). The pm-AMM market's `end_ts` is the first round's window start."
            ],
            "type": "i64"
          },
          {
            "name": "attempts",
            "docs": [
              "Windows followed so far, counting the current one (1 at open)."
            ],
            "type": "u16"
          },
          {
            "name": "maxAttempts",
            "docs": [
              "After this many failed windows the market resolves NO."
            ],
            "type": "u16"
          },
          {
            "name": "status",
            "type": {
              "defined": {
                "name": "marketStatus"
              }
            }
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "marketOpened",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "market",
            "type": "pubkey"
          },
          {
            "name": "pmAmmMarket",
            "type": "pubkey"
          },
          {
            "name": "marketId",
            "type": "u64"
          },
          {
            "name": "feed",
            "type": "pubkey"
          },
          {
            "name": "round",
            "type": "pubkey"
          },
          {
            "name": "windowStart",
            "type": "i64"
          },
          {
            "name": "threshold",
            "type": "u64"
          },
          {
            "name": "maxAttempts",
            "type": "u16"
          },
          {
            "name": "initialPriceBps",
            "type": "u16"
          },
          {
            "name": "rentPaid",
            "docs": [
              "Lamports pm-AMM took from the authority float, reimbursed by the opener."
            ],
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "marketStatus",
      "type": {
        "kind": "enum",
        "variants": [
          {
            "name": "unresolved"
          },
          {
            "name": "yes"
          },
          {
            "name": "no"
          }
        ]
      }
    }
  ]
};
