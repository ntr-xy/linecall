/**
 * Program IDL in camelCase format in order to be used in JS/TS.
 *
 * Note that this is only a type helper and is not the actual IDL. The original
 * IDL can be found at `target/idl/pmamm.json`.
 */
export type Pmamm = {
  "address": "83HQGng5ykjMKmoTKF4hmcq2kahQSvVVq2CF1yLSDtE2",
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
        "Open the market \"value > `threshold`\" on an oracle round. Permissionless.",
        "",
        "The round must be accepting markets: still `Phase::Open` (pending, before its window starts), and opened in",
        "the feed's current stats epoch (`Feed::stats_epoch`; a new spec or new hours starts one), whose history prices",
        "it. The feed must be rewarded (vetted by the oracle's config authority), have a cadence giving",
        "`MIN_ATTEMPTS..=MAX_ATTEMPTS` windows, and be eligible for the threshold at that window; the market opens at",
        "the feed's opening price (`oracle::odds::FeedPricing::{check_eligible, opening_price_bps}`, from one pricing",
        "of the feed). The market records the round's spec hash: only rounds of that spec decide it. pm-AMM's `end_ts`",
        "is the window start, so trading stops when counting starts; pm-AMM requires it to be more than 300 s away.",
        "`market_id` is pm-AMM's market PDA seed (caller-chosen, so a squatted id costs only a retry)."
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
            "Pays the adapter Market's rent and, through the authority PDA, everything pm-AMM's `initialize_market` takes."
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
          "name": "feed",
          "docs": [
            "The oracle feed (owner checked by `Account`), at its address by its stored bump."
          ]
        },
        {
          "name": "round",
          "docs": [
            "The feed's round the market opens on (owner checked by `Account`), at its address by its stored bump."
          ]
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
          "name": "tokenMetadataProgram",
          "address": "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s"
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
        },
        {
          "name": "eventAuthority"
        },
        {
          "name": "program"
        }
      ],
      "args": [
        {
          "name": "marketId",
          "type": "u64"
        },
        {
          "name": "threshold",
          "type": "u64"
        }
      ]
    },
    {
      "name": "resolve",
      "docs": [
        "Settle the market from the round it follows, or move it to the feed's next window. Permissionless.",
        "",
        "- Final: YES iff the value is more than K; the pm-AMM market resolves with the PDA signing.",
        "- A failed window (see [`WindowFailure`]): after `max_attempts` of them the market resolves NO; before that it",
        "follows the feed's next operating window.",
        "- Pending, or no round yet while one can still be opened: nothing to do yet (an error).",
        "- No round and too late to know why (`RoundExpired`): never resolved by this instruction."
      ],
      "discriminator": [
        246,
        150,
        236,
        206,
        108,
        63,
        58,
        10
      ],
      "accounts": [
        {
          "name": "market",
          "writable": true
        },
        {
          "name": "feed",
          "docs": [
            "The market's feed (owner checked by `Account`): its cadence and operating hours place the next window when a",
            "round never existed."
          ],
          "relations": [
            "market"
          ]
        },
        {
          "name": "round"
        },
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
          "name": "pmAmmMarket",
          "writable": true,
          "relations": [
            "market"
          ]
        },
        {
          "name": "pmAmmProgram",
          "address": "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"
        },
        {
          "name": "eventAuthority"
        },
        {
          "name": "program"
        }
      ],
      "args": []
    },
    {
      "name": "sweepFees",
      "docs": [
        "Move every creator fee held in one of the authority PDA's collateral token accounts to the oracle's reward",
        "vault, which funds verifier rewards. Permissionless: the destination is fixed."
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
            "The oracle's reward vault for the collateral mint (`[\"reward_vault\", mint]` under the oracle)."
          ],
          "writable": true
        },
        {
          "name": "tokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "eventAuthority"
        },
        {
          "name": "program"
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
    },
    {
      "name": "marketResolved",
      "discriminator": [
        89,
        67,
        230,
        95,
        143,
        106,
        199,
        202
      ]
    },
    {
      "name": "marketRolled",
      "discriminator": [
        193,
        133,
        223,
        181,
        141,
        247,
        64,
        62
      ]
    }
  ],
  "errors": [
    {
      "code": 7000,
      "name": "nothingToSweep",
      "msg": "the fee account holds no creator fees"
    },
    {
      "code": 7001,
      "name": "thresholdTooLarge",
      "msg": "the threshold is above name::MAX_THRESHOLD"
    },
    {
      "code": 7002,
      "name": "roundNotAcceptingMarkets",
      "msg": "the round is not accepting markets: it is no longer pending before its window"
    },
    {
      "code": 7003,
      "name": "wrongFeed",
      "msg": "the feed is not at its oracle address"
    },
    {
      "code": 7004,
      "name": "wrongRound",
      "msg": "the round is not the market's round on this feed"
    },
    {
      "code": 7005,
      "name": "notRewardVault",
      "msg": "fees go to the oracle's reward vault for the collateral mint"
    },
    {
      "code": 7006,
      "name": "marketResolved",
      "msg": "the market is already resolved"
    },
    {
      "code": 7007,
      "name": "roundPending",
      "msg": "the followed round has not settled yet"
    },
    {
      "code": 7008,
      "name": "roundNotOpenedYet",
      "msg": "the followed window has no round yet; open it with the oracle's open_round"
    },
    {
      "code": 7009,
      "name": "roundExpired",
      "msg": "the followed window has no round and is past the oracle's retention horizon: its round may have been closed"
    },
    {
      "code": 7010,
      "name": "cadenceOutOfRange",
      "msg": "the feed's cadence gives a number of windows outside MIN_ATTEMPTS..=MAX_ATTEMPTS"
    },
    {
      "code": 7011,
      "name": "feedNotRewarded",
      "msg": "markets open only on feeds the oracle rewards"
    },
    {
      "code": 7012,
      "name": "openCostAboveBound",
      "msg": "pm-AMM's initialize_market took more than open_cost_bound"
    },
    {
      "code": 7013,
      "name": "authorityCredited",
      "msg": "the authority PDA gained lamports during initialize_market"
    },
    {
      "code": 7014,
      "name": "roundEpochNotCurrent",
      "msg": "the round was opened in an earlier stats epoch than the feed's (before a spec or hours change): its history \\\n         does not price it"
    }
  ],
  "types": [
    {
      "name": "failReason",
      "docs": [
        "Why a round failed. Stored as one byte, its [`code`](FailReason::code) (append-only; codes never change).",
        "Borsh writes the variant position, which must equal the code: checked at compile time below, since",
        "Anchor's IDL rejects explicit discriminants."
      ],
      "type": {
        "kind": "enum",
        "variants": [
          {
            "name": "noQuorum"
          },
          {
            "name": "majorityNotOk"
          },
          {
            "name": "evidenceDisagreement"
          },
          {
            "name": "valueSpread"
          },
          {
            "name": "valueOutOfRange"
          },
          {
            "name": "notOpened"
          }
        ]
      }
    },
    {
      "name": "feed",
      "docs": [
        "`[\"feed\", name]`. A camera with a spec, a round cadence and its history under the current spec."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "creator",
            "type": "pubkey"
          },
          {
            "name": "registeredAt",
            "docs": [
              "When the feed was registered (unix seconds). No round exists for an earlier window."
            ],
            "type": "i64"
          },
          {
            "name": "bond",
            "docs": [
              "Bond held in the stake vault (0 once retired)."
            ],
            "type": "u64"
          },
          {
            "name": "status",
            "type": {
              "defined": {
                "name": "feedStatus"
              }
            }
          },
          {
            "name": "rewarded",
            "docs": [
              "Whether its Final rounds are allocated rewards. Set by the config authority only, so a feed nobody vetted",
              "(say, a one-second cadence run by colluding verifiers) cannot drain the pool."
            ],
            "type": "bool"
          },
          {
            "name": "specHash",
            "docs": [
              "Current spec. Rounds snapshot it at open."
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "specVersion",
            "docs": [
              "1 at registration, +1 per spec change."
            ],
            "type": "u32"
          },
          {
            "name": "cadenceSecs",
            "docs": [
              "Windows start at `offset_secs + k · cadence_secs` (unix seconds)."
            ],
            "type": "u32"
          },
          {
            "name": "offsetSecs",
            "type": "u32"
          },
          {
            "name": "quorum",
            "docs": [
              "Snapshotted into each round."
            ],
            "type": "u8"
          },
          {
            "name": "tolerance",
            "type": {
              "defined": {
                "name": "tolerance"
              }
            }
          },
          {
            "name": "roundsOpened",
            "docs": [
              "Rounds opened, ever."
            ],
            "type": "u64"
          },
          {
            "name": "cleanRounds",
            "docs": [
              "In the current stats epoch (`Feed::stats_epoch`): rounds finalized with a value, rounds failed, and the",
              "hour-of-day histogram. A new epoch resets them; rounds opened in an earlier one still settle but are not",
              "recorded."
            ],
            "type": "u64"
          },
          {
            "name": "failures",
            "type": "u64"
          },
          {
            "name": "histogram",
            "docs": [
              "Indexed by UTC hour of the window start."
            ],
            "type": {
              "array": [
                {
                  "defined": {
                    "name": "hourStats"
                  }
                },
                24
              ]
            }
          },
          {
            "name": "tag",
            "docs": [
              "Short display tag (market names): the first `tag_len` bytes, ASCII letters, digits or '-'. See [`Feed::tag`]."
            ],
            "type": {
              "array": [
                "u8",
                8
              ]
            }
          },
          {
            "name": "tagLen",
            "type": "u8"
          },
          {
            "name": "bump",
            "type": "u8"
          },
          {
            "name": "source",
            "docs": [
              "The stream verifiers read. Rounds snapshot it at open; `set_feed_source` changes it, and `sync_round_source`",
              "brings an earlier round whose window has not started up to date."
            ],
            "type": {
              "defined": {
                "name": "sourceLocatorParts"
              }
            }
          },
          {
            "name": "sourceOperator",
            "docs": [
              "The only key that may call `set_feed_source`, and only while its appointer is the feed's custodian. Set by",
              "the custodian (`set_feed_source_operator`), so an unattended source watcher never holds the custodian's key."
            ],
            "type": "pubkey"
          },
          {
            "name": "sourceOperatorAppointer",
            "docs": [
              "Who appointed `source_operator`: the creator at registration, then whoever called `set_feed_source_operator`.",
              "The operator acts only while this is `Feed::custodian`, so any change of custody (vetting, unvetting, a new",
              "config authority) retires an operator the previous custodian appointed, until the new one appoints one."
            ],
            "type": "pubkey"
          },
          {
            "name": "hours",
            "docs": [
              "Operating hours: bit h set when windows starting in UTC hour h are operating (`crate::schedule`). Only",
              "operating windows get rounds. Valid masks that fit the cadence only (`schedule::is_valid_hours`,",
              "`schedule::hours_fit_cadence`); set at registration, changed by the custodian (`set_feed_hours`)."
            ],
            "type": "u32"
          },
          {
            "name": "statsEpoch",
            "docs": [
              "The feed's statistics epoch: 1 at registration, +1 whenever what its history measures changes (a new spec,",
              "`update_feed_spec`; new operating hours, `set_feed_hours`), which resets the statistics",
              "([`Feed::start_stats_epoch`]). Rounds snapshot it at open; a settled round is recorded only if its epoch is",
              "the feed's current one. `spec_version` counts specs only."
            ],
            "type": "u32"
          },
          {
            "name": "name",
            "type": "string"
          },
          {
            "name": "specUri",
            "type": "string"
          }
        ]
      }
    },
    {
      "name": "feedStatus",
      "type": {
        "kind": "enum",
        "variants": [
          {
            "name": "active"
          },
          {
            "name": "retired"
          }
        ]
      }
    },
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
      "name": "hourStats",
      "docs": [
        "One hour-of-day bin (UTC hour of the window start). Integer statistics of the finalized values in that hour,",
        "plus the failures. See `crate::histogram` for the derived quantities."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "samples",
            "docs": [
              "Final rounds in this hour."
            ],
            "type": "u32"
          },
          {
            "name": "failures",
            "docs": [
              "Failed rounds in this hour."
            ],
            "type": "u32"
          },
          {
            "name": "sum",
            "docs": [
              "Σ value over the samples (each value ≤ MAX_VALUE, so this cannot overflow for u32 samples)."
            ],
            "type": "u64"
          },
          {
            "name": "sumSq",
            "docs": [
              "Σ value² over the samples."
            ],
            "type": "u128"
          }
        ]
      }
    },
    {
      "name": "market",
      "docs": [
        "One adapter market: a pm-AMM market whose authority is the adapter PDA, decided by the oracle round it follows.",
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
            "name": "specHash",
            "docs": [
              "The spec the market's question is measured under: its first round's `spec_hash`. A round under another spec",
              "is a failed window for this market."
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "threshold",
            "docs": [
              "K: the market resolves YES iff the verifiers' final value is more than K."
            ],
            "type": "u64"
          },
          {
            "name": "windowStart",
            "docs": [
              "Window start (unix seconds) of the round the market follows now: `oracle::state::round_address(feed,",
              "window_start)`. Starts at the round it opened on (the pm-AMM market's `end_ts`) and moves to the feed's next",
              "window each time the followed round fails."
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
            "docs": [
              "The round it opened on, and its window start (the pm-AMM `end_ts`)."
            ],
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
            "docs": [
              "From the feed's hour-of-day histogram (`oracle::odds::FeedPricing::opening_price_bps`)."
            ],
            "type": "u16"
          },
          {
            "name": "rentPaid",
            "docs": [
              "Lamports pm-AMM's `initialize_market` took, paid by the opener through the authority PDA."
            ],
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "marketResolved",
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
            "name": "windowStart",
            "docs": [
              "The window that decided it, and the windows followed counting it."
            ],
            "type": "i64"
          },
          {
            "name": "attempts",
            "type": "u16"
          },
          {
            "name": "outcome",
            "type": {
              "defined": {
                "name": "marketStatus"
              }
            }
          },
          {
            "name": "value",
            "docs": [
              "The final value, when a round finalized; `None` after `max_attempts` failed windows."
            ],
            "type": {
              "option": "u64"
            }
          }
        ]
      }
    },
    {
      "name": "marketRolled",
      "docs": [
        "A followed window failed and the market moved on to the next."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "market",
            "type": "pubkey"
          },
          {
            "name": "failedWindowStart",
            "type": "i64"
          },
          {
            "name": "failure",
            "type": {
              "defined": {
                "name": "windowFailure"
              }
            }
          },
          {
            "name": "windowStart",
            "docs": [
              "The window followed now, and the windows followed so far counting it."
            ],
            "type": "i64"
          },
          {
            "name": "attempts",
            "type": "u16"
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
    },
    {
      "name": "outcomeRecord",
      "docs": [
        "Fixed-width storage of an [`Outcome`] (42 bytes): `tag` 0 Pending, 1 Final (`value`, `evidence_root`), 2 Failed",
        "(`reason`, a `FailReason` code); unused fields are zero."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "tag",
            "type": "u8"
          },
          {
            "name": "value",
            "type": "u64"
          },
          {
            "name": "evidenceRoot",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "reason",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "round",
      "docs": [
        "`[\"round\", feed, window_start: i64 LE]`. Never re-keyed or retried; a consumer whose round fails follows",
        "`next_window_start`.",
        "",
        "**One round per operating window, within a horizon.** A window in the feed's operating hours gets exactly one round",
        "if anyone opens it less than `OPEN_HORIZON_SECS` after the window starts ([`window_creatable`]); opened late (at or",
        "after the start, or on a retired feed) it is created already `Failed { NotOpened }`. A window outside the hours",
        "gets none. A round is closed only after `Round::retained_until`, at least `MIN_ROUND_RETENTION_SECS` after its",
        "window started. So a missing account means ([`missing_round`]): outside the hours, once the window has started, no",
        "round under them; before the open horizon, not opened yet; between the horizons, never opened; after the retention",
        "horizon, unknown (never opened, or opened and since closed). Consumers must read a window before its retention",
        "horizon.",
        "",
        "Fixed-width: every field is at a fixed offset (see the layout test)."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "feed",
            "type": "pubkey"
          },
          {
            "name": "windowStart",
            "docs": [
              "Unix seconds. A Reading's `window.startMs` is this × 1000."
            ],
            "type": "i64"
          },
          {
            "name": "nextWindowStart",
            "docs": [
              "The feed's next operating window, under its operating hours at open (`Feed::next_operating_window_after`):",
              "where a consumer goes when this window fails."
            ],
            "type": "i64"
          },
          {
            "name": "specHash",
            "docs": [
              "Snapshotted at open; never change."
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "specVersion",
            "type": "u32"
          },
          {
            "name": "quorum",
            "type": "u8"
          },
          {
            "name": "tolerance",
            "type": {
              "defined": {
                "name": "tolerance"
              }
            }
          },
          {
            "name": "slashAmount",
            "type": "u64"
          },
          {
            "name": "roundRetentionSecs",
            "type": "u32"
          },
          {
            "name": "commitStart",
            "docs": [
              "Commits are accepted in `[commit_start, commit_end)`, reveals in `[commit_end, reveal_end)`, finalize from",
              "`reveal_end`."
            ],
            "type": "i64"
          },
          {
            "name": "commitEnd",
            "type": "i64"
          },
          {
            "name": "revealEnd",
            "type": "i64"
          },
          {
            "name": "commitCount",
            "type": "u16"
          },
          {
            "name": "revealCount",
            "type": "u16"
          },
          {
            "name": "settledCount",
            "docs": [
              "Commits settled (rewarded or penalized) and closed after the outcome."
            ],
            "type": "u16"
          },
          {
            "name": "payer",
            "docs": [
              "Opened the round; gets the rent back at close."
            ],
            "type": "pubkey"
          },
          {
            "name": "bump",
            "type": "u8"
          },
          {
            "name": "settledAt",
            "docs": [
              "When the round settled (unix seconds); meaningful once the outcome is settled. Starts the retention period."
            ],
            "type": "i64"
          },
          {
            "name": "rewardPerAgreeing",
            "docs": [
              "Reward allocated to each agreeing reveal at finalize (0 unless Final)."
            ],
            "type": "u64"
          },
          {
            "name": "result",
            "docs": [
              "The outcome; read it with [`Round::outcome`]."
            ],
            "type": {
              "defined": {
                "name": "outcomeRecord"
              }
            }
          },
          {
            "name": "source",
            "docs": [
              "The feed's source at open. Verifiers read this stream, taking it from the Round when they read. Brought up to",
              "date with the feed by `sync_round_source` while the round is pending and its window has not started; fixed",
              "from the window start."
            ],
            "type": {
              "defined": {
                "name": "sourceLocatorParts"
              }
            }
          },
          {
            "name": "statsEpoch",
            "docs": [
              "The feed's stats epoch at open (`Feed::stats_epoch`): the round is recorded in the feed's statistics only if it",
              "is still the feed's epoch when the round settles."
            ],
            "type": "u32"
          }
        ]
      }
    },
    {
      "name": "sourceLocatorParts",
      "docs": [
        "Which stream a feed watches (`parallax_core::source`): its binary form's fields, `platform || id_len || id`",
        "(34 bytes, the id's bytes then zeros). The spec names the camera by its view, so the locator lives on the Feed,",
        "where its source operator can follow a stream that rotates ids, and each Round snapshots it at open.",
        "",
        "Instruction data is only bytes: an instruction takes one through [`SourceLocatorParts::checked`], which accepts",
        "exactly what `SourceLocator::from_parts` accepts. Only checked values are stored."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "platform",
            "docs": [
              "`parallax_core::source::Platform` code."
            ],
            "type": "u8"
          },
          {
            "name": "idLen",
            "type": "u8"
          },
          {
            "name": "id",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          }
        ]
      }
    },
    {
      "name": "tolerance",
      "docs": [
        "How far a reveal may sit from the median and still agree: `|value − median| ≤ max(abs, median · bps / 10000)`."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "abs",
            "type": "u32"
          },
          {
            "name": "bps",
            "docs": [
              "At most 10000."
            ],
            "type": "u16"
          }
        ]
      }
    },
    {
      "name": "windowFailure",
      "docs": [
        "Why a followed window counts as failed."
      ],
      "type": {
        "kind": "enum",
        "variants": [
          {
            "name": "round",
            "fields": [
              {
                "name": "reason",
                "type": {
                  "defined": {
                    "name": "failReason"
                  }
                }
              }
            ]
          },
          {
            "name": "neverOpened"
          },
          {
            "name": "specChanged"
          },
          {
            "name": "outsideHours"
          }
        ]
      }
    }
  ]
};
