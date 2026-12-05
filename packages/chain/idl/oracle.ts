/**
 * Program IDL in camelCase format in order to be used in JS/TS.
 *
 * Note that this is only a type helper and is not the actual IDL. The original
 * IDL can be found at `target/idl/oracle.json`.
 */
export type Oracle = {
  "address": "2M8aPFP4oq7uW7yLMWNEavoCRCkSTp9RJoEiy1BGDJUJ",
  "metadata": {
    "name": "oracle",
    "version": "0.1.0",
    "spec": "0.1.0",
    "description": "Parallax oracle: feeds, verifiers, commit-reveal rounds, hour-of-day histogram, reward pool"
  },
  "instructions": [
    {
      "name": "acceptAuthority",
      "discriminator": [
        107,
        86,
        198,
        91,
        33,
        12,
        107,
        160
      ],
      "accounts": [
        {
          "name": "newAuthority",
          "signer": true
        },
        {
          "name": "config",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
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
      "name": "addStake",
      "discriminator": [
        58,
        135,
        189,
        105,
        160,
        120,
        165,
        224
      ],
      "accounts": [
        {
          "name": "authority",
          "signer": true,
          "relations": [
            "verifier"
          ]
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "verifier",
          "writable": true
        },
        {
          "name": "authorityToken",
          "writable": true
        },
        {
          "name": "stakeVault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  115,
                  116,
                  97,
                  107,
                  101,
                  95,
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "config.mint",
                "account": "config"
              }
            ]
          }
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
      "args": [
        {
          "name": "amount",
          "type": "u64"
        }
      ]
    },
    {
      "name": "approveVerifier",
      "docs": [
        "Config authority only: admits a registered verifier to commit."
      ],
      "discriminator": [
        109,
        61,
        81,
        108,
        237,
        30,
        119,
        228
      ],
      "accounts": [
        {
          "name": "authority",
          "signer": true,
          "relations": [
            "config"
          ]
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "verifier",
          "writable": true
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
      "name": "claimRewards",
      "discriminator": [
        4,
        144,
        132,
        71,
        116,
        23,
        151,
        80
      ],
      "accounts": [
        {
          "name": "authority",
          "signer": true,
          "relations": [
            "verifier"
          ]
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "pool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "verifier",
          "writable": true
        },
        {
          "name": "rewardVault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  101,
                  119,
                  97,
                  114,
                  100,
                  95,
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "config.mint",
                "account": "config"
              }
            ]
          }
        },
        {
          "name": "destination",
          "docs": [
            "Never the reward vault itself: Anchor refuses the same mutable account twice."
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
    },
    {
      "name": "closeCommit",
      "discriminator": [
        10,
        100,
        166,
        222,
        189,
        214,
        149,
        26
      ],
      "accounts": [
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "round",
          "writable": true,
          "relations": [
            "commit"
          ]
        },
        {
          "name": "verifier",
          "writable": true
        },
        {
          "name": "commit",
          "writable": true
        },
        {
          "name": "payer",
          "writable": true,
          "relations": [
            "commit"
          ]
        },
        {
          "name": "stakeVault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  115,
                  116,
                  97,
                  107,
                  101,
                  95,
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "config.mint",
                "account": "config"
              }
            ]
          }
        },
        {
          "name": "treasury",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  116,
                  114,
                  101,
                  97,
                  115,
                  117,
                  114,
                  121
                ]
              },
              {
                "kind": "account",
                "path": "config.mint",
                "account": "config"
              }
            ]
          }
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
    },
    {
      "name": "closeRound",
      "discriminator": [
        149,
        14,
        81,
        88,
        230,
        226,
        234,
        37
      ],
      "accounts": [
        {
          "name": "round",
          "writable": true
        },
        {
          "name": "payer",
          "writable": true,
          "relations": [
            "round"
          ]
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
      "name": "commit",
      "discriminator": [
        223,
        140,
        142,
        165,
        229,
        208,
        156,
        74
      ],
      "accounts": [
        {
          "name": "operator",
          "writable": true,
          "signer": true
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "verifier",
          "writable": true
        },
        {
          "name": "round",
          "writable": true
        },
        {
          "name": "commit",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  109,
                  109,
                  105,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "round"
              },
              {
                "kind": "account",
                "path": "verifier"
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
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
          "name": "commitment",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    },
    {
      "name": "depositRewards",
      "discriminator": [
        52,
        249,
        112,
        72,
        206,
        161,
        196,
        1
      ],
      "accounts": [
        {
          "name": "depositor",
          "signer": true
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "depositorToken",
          "writable": true
        },
        {
          "name": "rewardVault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  101,
                  119,
                  97,
                  114,
                  100,
                  95,
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "config.mint",
                "account": "config"
              }
            ]
          }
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
      "args": [
        {
          "name": "amount",
          "type": "u64"
        }
      ]
    },
    {
      "name": "finalize",
      "docs": [
        "Remaining accounts: every revealed commit of the round, in strictly ascending address order."
      ],
      "discriminator": [
        171,
        61,
        218,
        56,
        127,
        115,
        12,
        217
      ],
      "accounts": [
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "pool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "rewardVault",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  101,
                  119,
                  97,
                  114,
                  100,
                  95,
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "config.mint",
                "account": "config"
              }
            ]
          }
        },
        {
          "name": "feed",
          "writable": true
        },
        {
          "name": "round",
          "writable": true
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
      "name": "initConfig",
      "docs": [
        "Creates the config, the reward pool and both vaults. Only the program's upgrade authority."
      ],
      "discriminator": [
        23,
        235,
        115,
        232,
        168,
        96,
        1,
        231
      ],
      "accounts": [
        {
          "name": "authority",
          "writable": true,
          "signer": true
        },
        {
          "name": "oracleProgram",
          "docs": [
            "This program, whose program data names its upgrade authority. Not `program`: `#[event_cpi]` appends that name."
          ],
          "address": "2M8aPFP4oq7uW7yLMWNEavoCRCkSTp9RJoEiy1BGDJUJ"
        },
        {
          "name": "programData"
        },
        {
          "name": "config",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "pool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "mint"
        },
        {
          "name": "stakeVault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  115,
                  116,
                  97,
                  107,
                  101,
                  95,
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "mint"
              }
            ]
          }
        },
        {
          "name": "rewardVault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  101,
                  119,
                  97,
                  114,
                  100,
                  95,
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "mint"
              }
            ]
          }
        },
        {
          "name": "treasury",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  116,
                  114,
                  101,
                  97,
                  115,
                  117,
                  114,
                  121
                ]
              },
              {
                "kind": "account",
                "path": "mint"
              }
            ]
          }
        },
        {
          "name": "tokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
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
          "name": "params",
          "type": {
            "defined": {
              "name": "configParams"
            }
          }
        }
      ]
    },
    {
      "name": "openRound",
      "discriminator": [
        66,
        235,
        123,
        240,
        8,
        35,
        185,
        159
      ],
      "accounts": [
        {
          "name": "payer",
          "writable": true,
          "signer": true
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "feed",
          "writable": true
        },
        {
          "name": "round",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  111,
                  117,
                  110,
                  100
                ]
              },
              {
                "kind": "account",
                "path": "feed"
              },
              {
                "kind": "arg",
                "path": "windowStart"
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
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
          "name": "windowStart",
          "type": "i64"
        }
      ]
    },
    {
      "name": "proposeAuthority",
      "docs": [
        "Config authority only: names the next authority (`None` cancels). It takes over when it accepts."
      ],
      "discriminator": [
        20,
        148,
        236,
        198,
        76,
        119,
        99,
        142
      ],
      "accounts": [
        {
          "name": "authority",
          "signer": true,
          "relations": [
            "config"
          ]
        },
        {
          "name": "config",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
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
          "name": "newAuthority",
          "type": {
            "option": "pubkey"
          }
        }
      ]
    },
    {
      "name": "registerFeed",
      "docs": [
        "`tag`: 1..=8 ASCII letters, digits or '-', shown in market names. `hours`: the operating hours, a non-zero",
        "mask of UTC hours, every hour if the cadence is above an hour (`schedule`). `source`: a valid locator",
        "(`parallax_core::source`). `source_operator`: who may change the source (the creator may name itself)."
      ],
      "discriminator": [
        138,
        181,
        114,
        65,
        71,
        145,
        61,
        111
      ],
      "accounts": [
        {
          "name": "creator",
          "writable": true,
          "signer": true
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "feed",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  102,
                  101,
                  101,
                  100
                ]
              },
              {
                "kind": "arg",
                "path": "name"
              }
            ]
          }
        },
        {
          "name": "creatorToken",
          "writable": true
        },
        {
          "name": "stakeVault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  115,
                  116,
                  97,
                  107,
                  101,
                  95,
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "config.mint",
                "account": "config"
              }
            ]
          }
        },
        {
          "name": "tokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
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
          "name": "name",
          "type": "string"
        },
        {
          "name": "tag",
          "type": "string"
        },
        {
          "name": "specHash",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        },
        {
          "name": "specUri",
          "type": "string"
        },
        {
          "name": "cadenceSecs",
          "type": "u32"
        },
        {
          "name": "offsetSecs",
          "type": "u32"
        },
        {
          "name": "hours",
          "type": "u32"
        },
        {
          "name": "source",
          "type": {
            "defined": {
              "name": "sourceLocatorParts"
            }
          }
        },
        {
          "name": "sourceOperator",
          "type": "pubkey"
        }
      ]
    },
    {
      "name": "registerVerifier",
      "discriminator": [
        67,
        234,
        172,
        169,
        184,
        188,
        145,
        156
      ],
      "accounts": [
        {
          "name": "authority",
          "writable": true,
          "signer": true
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "verifier",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  101,
                  114,
                  105,
                  102,
                  105,
                  101,
                  114
                ]
              },
              {
                "kind": "account",
                "path": "authority"
              }
            ]
          }
        },
        {
          "name": "authorityToken",
          "writable": true
        },
        {
          "name": "stakeVault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  115,
                  116,
                  97,
                  107,
                  101,
                  95,
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "config.mint",
                "account": "config"
              }
            ]
          }
        },
        {
          "name": "tokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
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
          "name": "operator",
          "type": "pubkey"
        },
        {
          "name": "stake",
          "type": "u64"
        }
      ]
    },
    {
      "name": "retireFeed",
      "docs": [
        "The feed's custodian (`Feed::custodian`): no new rounds; the bond goes back to the creator."
      ],
      "discriminator": [
        35,
        77,
        161,
        246,
        217,
        155,
        191,
        117
      ],
      "accounts": [
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "feed",
          "writable": true
        },
        {
          "name": "destination",
          "docs": [
            "A token account of the feed's creator: the bond goes back to the creator whoever retires the feed."
          ],
          "writable": true
        },
        {
          "name": "stakeVault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  115,
                  116,
                  97,
                  107,
                  101,
                  95,
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "config.mint",
                "account": "config"
              }
            ]
          }
        },
        {
          "name": "tokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "authority",
          "docs": [
            "`Feed::custodian`: the creator, or the config authority once the feed is rewarded."
          ],
          "signer": true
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
      "name": "reveal",
      "discriminator": [
        9,
        35,
        59,
        190,
        167,
        249,
        76,
        115
      ],
      "accounts": [
        {
          "name": "operator",
          "signer": true
        },
        {
          "name": "verifier"
        },
        {
          "name": "round",
          "writable": true
        },
        {
          "name": "commit",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  109,
                  109,
                  105,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "round"
              },
              {
                "kind": "account",
                "path": "verifier"
              }
            ]
          }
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
          "name": "status",
          "type": "u8"
        },
        {
          "name": "salt",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    },
    {
      "name": "revokeVerifier",
      "docs": [
        "Config authority only: stops a verifier from committing (its open commits still settle)."
      ],
      "discriminator": [
        241,
        50,
        210,
        153,
        161,
        110,
        90,
        123
      ],
      "accounts": [
        {
          "name": "authority",
          "signer": true,
          "relations": [
            "config"
          ]
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "verifier",
          "writable": true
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
      "name": "setFeedHours",
      "docs": [
        "The feed's custodian (`Feed::custodian`): the active feed's operating hours, a non-zero mask of UTC hours (every",
        "hour if the cadence is above an hour). Starts a new stats epoch."
      ],
      "discriminator": [
        61,
        219,
        12,
        94,
        28,
        224,
        51,
        5
      ],
      "accounts": [
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "feed",
          "writable": true
        },
        {
          "name": "authority",
          "docs": [
            "`Feed::custodian`: the creator, or the config authority once the feed is rewarded."
          ],
          "signer": true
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
          "name": "hours",
          "type": "u32"
        }
      ]
    },
    {
      "name": "setFeedRewarded",
      "docs": [
        "Config authority only: whether the feed's Final rounds are allocated rewards. Also who is the feed's custodian",
        "(`Feed::custodian`): unrewarding a feed hands its spec, retirement and source operator back to its creator."
      ],
      "discriminator": [
        221,
        121,
        238,
        100,
        198,
        206,
        87,
        192
      ],
      "accounts": [
        {
          "name": "authority",
          "signer": true,
          "relations": [
            "config"
          ]
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "feed",
          "writable": true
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
          "name": "rewarded",
          "type": "bool"
        }
      ]
    },
    {
      "name": "setFeedSource",
      "docs": [
        "The feed's source operator only, while the custodian is who appointed it; the feed must be active. Rounds",
        "already open keep their snapshot until `sync_round_source`."
      ],
      "discriminator": [
        43,
        28,
        95,
        43,
        2,
        31,
        95,
        250
      ],
      "accounts": [
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "feed",
          "writable": true
        },
        {
          "name": "operator",
          "docs": [
            "The feed's source operator only, and only while the custodian (`Feed::custodian`) is who appointed it: the",
            "custodian controls the source by appointing the operator, and a change of custody retires the old one."
          ],
          "signer": true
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
          "name": "source",
          "type": {
            "defined": {
              "name": "sourceLocatorParts"
            }
          }
        }
      ]
    },
    {
      "name": "setFeedSourceOperator",
      "docs": [
        "The feed's custodian (`Feed::custodian`): names the key that may change the feed's source."
      ],
      "discriminator": [
        69,
        43,
        238,
        207,
        173,
        211,
        15,
        115
      ],
      "accounts": [
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "feed",
          "writable": true
        },
        {
          "name": "authority",
          "docs": [
            "`Feed::custodian`: the creator, or the config authority once the feed is rewarded."
          ],
          "signer": true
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
          "name": "operator",
          "type": "pubkey"
        }
      ]
    },
    {
      "name": "setFeedSpecUri",
      "docs": [
        "Creator only. The spec's bytes are unchanged, so the version is too."
      ],
      "discriminator": [
        66,
        163,
        20,
        125,
        187,
        154,
        145,
        244
      ],
      "accounts": [
        {
          "name": "creator",
          "signer": true,
          "relations": [
            "feed"
          ]
        },
        {
          "name": "feed",
          "writable": true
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
          "name": "specUri",
          "type": "string"
        }
      ]
    },
    {
      "name": "setOperator",
      "discriminator": [
        238,
        153,
        101,
        169,
        243,
        131,
        36,
        1
      ],
      "accounts": [
        {
          "name": "authority",
          "signer": true,
          "relations": [
            "verifier"
          ]
        },
        {
          "name": "verifier",
          "writable": true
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
          "name": "operator",
          "type": "pubkey"
        }
      ]
    },
    {
      "name": "syncRoundSource",
      "docs": [
        "Permissionless: copies the feed's source onto one of its pending rounds whose window has not started, opened",
        "under the feed's current spec before its source last changed."
      ],
      "discriminator": [
        123,
        253,
        171,
        238,
        81,
        236,
        206,
        195
      ],
      "accounts": [
        {
          "name": "feed"
        },
        {
          "name": "round",
          "writable": true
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
      "name": "updateConfig",
      "docs": [
        "Config authority only. Applies to feeds registered and rounds opened afterwards."
      ],
      "discriminator": [
        29,
        158,
        252,
        191,
        10,
        83,
        219,
        99
      ],
      "accounts": [
        {
          "name": "authority",
          "signer": true,
          "relations": [
            "config"
          ]
        },
        {
          "name": "config",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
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
          "name": "params",
          "type": {
            "defined": {
              "name": "configParams"
            }
          }
        }
      ]
    },
    {
      "name": "updateFeedSpec",
      "docs": [
        "The feed's custodian: the creator, or only the config authority once the feed is rewarded (`Feed::custodian`)."
      ],
      "discriminator": [
        96,
        182,
        118,
        89,
        178,
        111,
        37,
        35
      ],
      "accounts": [
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "feed",
          "writable": true
        },
        {
          "name": "authority",
          "docs": [
            "`Feed::custodian`: the creator, or the config authority once the feed is rewarded."
          ],
          "signer": true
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
          "name": "specHash",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        },
        {
          "name": "specUri",
          "type": "string"
        }
      ]
    },
    {
      "name": "updateFeedTerms",
      "docs": [
        "Config authority only: a feed's quorum and tolerance for rounds opened afterwards."
      ],
      "discriminator": [
        226,
        26,
        222,
        113,
        54,
        175,
        192,
        123
      ],
      "accounts": [
        {
          "name": "authority",
          "signer": true,
          "relations": [
            "config"
          ]
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "feed",
          "writable": true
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
        }
      ]
    },
    {
      "name": "withdrawStake",
      "discriminator": [
        153,
        8,
        22,
        138,
        105,
        176,
        87,
        66
      ],
      "accounts": [
        {
          "name": "authority",
          "signer": true,
          "relations": [
            "verifier"
          ]
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "verifier",
          "writable": true
        },
        {
          "name": "authorityToken",
          "writable": true
        },
        {
          "name": "stakeVault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  115,
                  116,
                  97,
                  107,
                  101,
                  95,
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "config.mint",
                "account": "config"
              }
            ]
          }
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
      "args": [
        {
          "name": "amount",
          "type": "u64"
        }
      ]
    },
    {
      "name": "withdrawTreasury",
      "docs": [
        "Config authority only: moves slashed stake out of the treasury."
      ],
      "discriminator": [
        40,
        63,
        122,
        158,
        144,
        216,
        83,
        96
      ],
      "accounts": [
        {
          "name": "authority",
          "signer": true,
          "relations": [
            "config"
          ]
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "treasury",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  116,
                  114,
                  101,
                  97,
                  115,
                  117,
                  114,
                  121
                ]
              },
              {
                "kind": "account",
                "path": "config.mint",
                "account": "config"
              }
            ]
          }
        },
        {
          "name": "destination",
          "docs": [
            "Never the treasury itself: Anchor refuses the same mutable account twice."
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
      "args": [
        {
          "name": "amount",
          "type": "u64"
        }
      ]
    }
  ],
  "accounts": [
    {
      "name": "commit",
      "discriminator": [
        222,
        158,
        102,
        118,
        51,
        65,
        166,
        130
      ]
    },
    {
      "name": "config",
      "discriminator": [
        155,
        12,
        170,
        224,
        30,
        250,
        204,
        130
      ]
    },
    {
      "name": "feed",
      "discriminator": [
        69,
        191,
        16,
        227,
        132,
        187,
        84,
        227
      ]
    },
    {
      "name": "rewardPool",
      "discriminator": [
        134,
        121,
        197,
        211,
        133,
        154,
        82,
        32
      ]
    },
    {
      "name": "round",
      "discriminator": [
        87,
        127,
        165,
        51,
        73,
        78,
        116,
        174
      ]
    },
    {
      "name": "verifier",
      "discriminator": [
        195,
        177,
        185,
        71,
        72,
        61,
        77,
        112
      ]
    }
  ],
  "events": [
    {
      "name": "authorityChanged",
      "discriminator": [
        31,
        19,
        174,
        152,
        4,
        82,
        215,
        226
      ]
    },
    {
      "name": "authorityProposed",
      "discriminator": [
        244,
        117,
        94,
        112,
        53,
        151,
        35,
        89
      ]
    },
    {
      "name": "commitRevealed",
      "discriminator": [
        108,
        102,
        42,
        208,
        83,
        47,
        82,
        80
      ]
    },
    {
      "name": "commitSettled",
      "discriminator": [
        5,
        142,
        112,
        100,
        161,
        153,
        184,
        218
      ]
    },
    {
      "name": "committed",
      "discriminator": [
        70,
        158,
        162,
        86,
        29,
        111,
        143,
        226
      ]
    },
    {
      "name": "configUpdated",
      "discriminator": [
        40,
        241,
        230,
        122,
        11,
        19,
        198,
        194
      ]
    },
    {
      "name": "feedHoursSet",
      "discriminator": [
        190,
        43,
        173,
        239,
        122,
        247,
        217,
        166
      ]
    },
    {
      "name": "feedRegistered",
      "discriminator": [
        96,
        127,
        205,
        247,
        125,
        203,
        93,
        60
      ]
    },
    {
      "name": "feedRetired",
      "discriminator": [
        89,
        179,
        117,
        85,
        86,
        77,
        89,
        4
      ]
    },
    {
      "name": "feedRewardedSet",
      "discriminator": [
        249,
        171,
        210,
        76,
        93,
        50,
        85,
        4
      ]
    },
    {
      "name": "feedSourceOperatorSet",
      "discriminator": [
        58,
        4,
        181,
        135,
        237,
        86,
        134,
        193
      ]
    },
    {
      "name": "feedSourceUpdated",
      "discriminator": [
        30,
        215,
        13,
        172,
        139,
        209,
        19,
        75
      ]
    },
    {
      "name": "feedSpecUpdated",
      "discriminator": [
        133,
        215,
        177,
        87,
        52,
        36,
        216,
        186
      ]
    },
    {
      "name": "feedStatsEpochStarted",
      "discriminator": [
        230,
        206,
        81,
        79,
        192,
        43,
        213,
        83
      ]
    },
    {
      "name": "feedTermsUpdated",
      "discriminator": [
        255,
        57,
        2,
        135,
        2,
        126,
        93,
        245
      ]
    },
    {
      "name": "rewardsClaimed",
      "discriminator": [
        75,
        98,
        88,
        18,
        219,
        112,
        88,
        121
      ]
    },
    {
      "name": "rewardsDeposited",
      "discriminator": [
        120,
        19,
        149,
        33,
        111,
        163,
        248,
        156
      ]
    },
    {
      "name": "roundClosed",
      "discriminator": [
        45,
        243,
        28,
        22,
        132,
        70,
        175,
        226
      ]
    },
    {
      "name": "roundFinalized",
      "discriminator": [
        43,
        187,
        17,
        193,
        36,
        241,
        48,
        82
      ]
    },
    {
      "name": "roundOpened",
      "discriminator": [
        99,
        173,
        228,
        72,
        142,
        57,
        109,
        178
      ]
    },
    {
      "name": "roundSourceSynced",
      "discriminator": [
        221,
        20,
        90,
        157,
        110,
        14,
        169,
        180
      ]
    },
    {
      "name": "treasuryWithdrawn",
      "discriminator": [
        143,
        181,
        157,
        169,
        87,
        155,
        170,
        46
      ]
    },
    {
      "name": "verifierStakeChanged",
      "discriminator": [
        179,
        133,
        221,
        160,
        238,
        79,
        87,
        56
      ]
    },
    {
      "name": "verifierStatusChanged",
      "discriminator": [
        45,
        149,
        48,
        91,
        23,
        125,
        24,
        223
      ]
    }
  ],
  "errors": [
    {
      "code": 6000,
      "name": "invalidQuorum",
      "msg": "quorum must be at least 1 and at most MAX_COMMITS"
    },
    {
      "code": 6001,
      "name": "invalidTolerance",
      "msg": "tolerance bps must be at most 10000"
    },
    {
      "code": 6002,
      "name": "invalidPhaseDurations",
      "msg": "every phase duration must be positive"
    },
    {
      "code": 6003,
      "name": "invalidFeedName",
      "msg": "feed name must be 1..=32 bytes"
    },
    {
      "code": 6004,
      "name": "invalidSpecUri",
      "msg": "spec URI must be 1..=200 bytes"
    },
    {
      "code": 6005,
      "name": "invalidCadence",
      "msg": "cadence must be positive and the offset smaller than it"
    },
    {
      "code": 6006,
      "name": "specUnchanged",
      "msg": "the new spec hash equals the current one"
    },
    {
      "code": 6007,
      "name": "notFeedCreator",
      "msg": "only the feed creator may do this"
    },
    {
      "code": 6008,
      "name": "notVerifierAuthority",
      "msg": "only the verifier's authority may do this"
    },
    {
      "code": 6009,
      "name": "notOperator",
      "msg": "only the verifier's operator may do this"
    },
    {
      "code": 6010,
      "name": "zeroAmount",
      "msg": "amount must be positive"
    },
    {
      "code": 6011,
      "name": "windowNotAligned",
      "msg": "window start is not on the feed's cadence"
    },
    {
      "code": 6012,
      "name": "notCommitPhase",
      "msg": "the round is not in its commit phase"
    },
    {
      "code": 6013,
      "name": "notRevealPhase",
      "msg": "the round is not in its reveal phase"
    },
    {
      "code": 6014,
      "name": "notSettlingPhase",
      "msg": "the round can be finalized only after its reveal phase and only once"
    },
    {
      "code": 6015,
      "name": "roundNotSettled",
      "msg": "the round is not settled"
    },
    {
      "code": 6016,
      "name": "roundFull",
      "msg": "the round has MAX_COMMITS commits"
    },
    {
      "code": 6017,
      "name": "verifierInactive",
      "msg": "the verifier's stake is below the minimum"
    },
    {
      "code": 6018,
      "name": "alreadyRevealed",
      "msg": "this commit is already revealed"
    },
    {
      "code": 6019,
      "name": "commitmentMismatch",
      "msg": "the reveal does not match the commitment"
    },
    {
      "code": 6020,
      "name": "valueWithoutOk",
      "msg": "a reading that is not ok must reveal value 0"
    },
    {
      "code": 6021,
      "name": "unknownStatus",
      "msg": "unknown reading status code"
    },
    {
      "code": 6022,
      "name": "revealCountMismatch",
      "msg": "finalize needs exactly the round's revealed commits"
    },
    {
      "code": 6023,
      "name": "commitsNotAscending",
      "msg": "finalize needs the revealed commits in strictly ascending address order"
    },
    {
      "code": 6024,
      "name": "notARevealedCommit",
      "msg": "account is not a revealed commit of this round"
    },
    {
      "code": 6025,
      "name": "commitsOpen",
      "msg": "the round still has unsettled commits"
    },
    {
      "code": 6026,
      "name": "insufficientStake",
      "msg": "withdrawal would leave less than min_stake + exposure while commits are open, or exceeds the stake"
    },
    {
      "code": 6027,
      "name": "overflow",
      "msg": "arithmetic overflow"
    },
    {
      "code": 6028,
      "name": "nothingToClaim",
      "msg": "the verifier has no pending rewards"
    },
    {
      "code": 6029,
      "name": "retentionNotOver",
      "msg": "the round's retention period has not passed"
    },
    {
      "code": 6030,
      "name": "feedNotActive",
      "msg": "the feed is not active"
    },
    {
      "code": 6031,
      "name": "notUpgradeAuthority",
      "msg": "only the program's upgrade authority may create the config"
    },
    {
      "code": 6032,
      "name": "notConfigAuthority",
      "msg": "only the config authority may do this"
    },
    {
      "code": 6033,
      "name": "invalidMinStake",
      "msg": "minimum stake must be positive"
    },
    {
      "code": 6034,
      "name": "stakeBelowMinimum",
      "msg": "stake below the minimum"
    },
    {
      "code": 6035,
      "name": "valueOutOfRange",
      "msg": "value exceeds MAX_VALUE"
    },
    {
      "code": 6036,
      "name": "ineligibleFeedHistory",
      "msg": "ineligible: the feed has too few clean rounds"
    },
    {
      "code": 6037,
      "name": "ineligibleHourHistory",
      "msg": "ineligible: too few samples for this hour of day"
    },
    {
      "code": 6038,
      "name": "ineligibleExpectedValue",
      "msg": "ineligible: the expected value for this hour of day is below the floor"
    },
    {
      "code": 6039,
      "name": "ineligibleThreshold",
      "msg": "ineligible: the threshold makes the outcome near-certain"
    },
    {
      "code": 6040,
      "name": "windowTooFar",
      "msg": "the window starts further ahead than max_open_lead_secs"
    },
    {
      "code": 6041,
      "name": "invalidOpenLead",
      "msg": "max_open_lead_secs must be positive"
    },
    {
      "code": 6042,
      "name": "invalidFeedTag",
      "msg": "feed tag must be 1..=8 ASCII letters, digits or '-'"
    },
    {
      "code": 6043,
      "name": "verifierNotApproved",
      "msg": "the verifier is not approved"
    },
    {
      "code": 6044,
      "name": "wrongFeed",
      "msg": "the feed is not this round's feed"
    },
    {
      "code": 6045,
      "name": "wrongVerifier",
      "msg": "the verifier is not this commit's verifier"
    },
    {
      "code": 6046,
      "name": "wrongPayer",
      "msg": "the rent receiver is not the account's payer"
    },
    {
      "code": 6047,
      "name": "notPendingAuthority",
      "msg": "no authority change is pending for this signer"
    },
    {
      "code": 6048,
      "name": "rewardOverflow",
      "msg": "reward accounting overflowed"
    },
    {
      "code": 6049,
      "name": "invalidSlashAmount",
      "msg": "slash_amount must be at most min_stake"
    },
    {
      "code": 6050,
      "name": "invalidRetention",
      "msg": "round_retention_secs must be at least MIN_ROUND_RETENTION_SECS"
    },
    {
      "code": 6051,
      "name": "invalidAllocation",
      "msg": "allocation_bps must be 1..=10000"
    },
    {
      "code": 6052,
      "name": "windowBeforeFeed",
      "msg": "the window started before the feed was registered"
    },
    {
      "code": 6053,
      "name": "windowExpired",
      "msg": "the window started OPEN_HORIZON_SECS ago or more; its round can no longer be created"
    },
    {
      "code": 6054,
      "name": "unknownOutcome",
      "msg": "the round's stored outcome is not one this program writes"
    },
    {
      "code": 6055,
      "name": "ineligibleFailureRate",
      "msg": "too many of the hour's rounds failed for a market to open on it"
    },
    {
      "code": 6056,
      "name": "notCustodian",
      "msg": "only the feed's custodian may do this: its creator, or the config authority once it is rewarded"
    },
    {
      "code": 6057,
      "name": "statusNotCommittable",
      "msg": "only footage-derived statuses (ok, view_mismatch) may be revealed"
    },
    {
      "code": 6058,
      "name": "invalidSource",
      "msg": "not a valid source locator (parallax_core::source)"
    },
    {
      "code": 6059,
      "name": "invalidSourceOperator",
      "msg": "the source operator must not be the default public key"
    },
    {
      "code": 6060,
      "name": "sourceUnchanged",
      "msg": "the new source equals the current one"
    },
    {
      "code": 6061,
      "name": "notSourceOperator",
      "msg": "only the feed's source operator may do this"
    },
    {
      "code": 6062,
      "name": "staleSourceOperator",
      "msg": "the source operator was appointed by someone who is no longer the feed's custodian"
    },
    {
      "code": 6063,
      "name": "notCanonicalRound",
      "msg": "the account is not the Round address of its feed and window"
    },
    {
      "code": 6064,
      "name": "roundAlreadySettled",
      "msg": "the round is settled"
    },
    {
      "code": 6065,
      "name": "windowStarted",
      "msg": "the round's window has started; its source is fixed"
    },
    {
      "code": 6066,
      "name": "roundSpecOutdated",
      "msg": "the round was opened under another spec than the feed's current one"
    },
    {
      "code": 6067,
      "name": "roundSourceInSync",
      "msg": "the round's source already equals the feed's"
    },
    {
      "code": 6068,
      "name": "invalidHours",
      "msg": "operating hours must be a non-zero mask of UTC hours 0..=23"
    },
    {
      "code": 6069,
      "name": "windowOutsideHours",
      "msg": "the window is outside the feed's operating hours"
    },
    {
      "code": 6070,
      "name": "noOperatingWindow",
      "msg": "the feed's cadence reaches no operating window within the search horizon"
    },
    {
      "code": 6071,
      "name": "hoursUnchanged",
      "msg": "the new operating hours equal the current ones"
    },
    {
      "code": 6072,
      "name": "hoursNeedHourlyCadence",
      "msg": "a feed with a cadence above an hour must operate every hour"
    }
  ],
  "types": [
    {
      "name": "authorityChanged",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "previous",
            "type": "pubkey"
          },
          {
            "name": "authority",
            "type": "pubkey"
          }
        ]
      }
    },
    {
      "name": "authorityProposed",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "authority",
            "type": "pubkey"
          },
          {
            "name": "proposed",
            "type": {
              "option": "pubkey"
            }
          }
        ]
      }
    },
    {
      "name": "commit",
      "docs": [
        "`[\"commit\", round, verifier]`. One verifier's commitment for one round."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "round",
            "type": "pubkey"
          },
          {
            "name": "verifier",
            "type": "pubkey"
          },
          {
            "name": "payer",
            "docs": [
              "Paid the rent (the operator at commit time); gets it back at close."
            ],
            "type": "pubkey"
          },
          {
            "name": "commitment",
            "docs": [
              "`parallax_core::commitment::commitment(round, verifier, reveal, salt)`."
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "bump",
            "type": "u8"
          },
          {
            "name": "reveal",
            "docs": [
              "Set by reveal."
            ],
            "type": {
              "option": {
                "defined": {
                  "name": "revealed"
                }
              }
            }
          }
        ]
      }
    },
    {
      "name": "commitRevealed",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "round",
            "type": "pubkey"
          },
          {
            "name": "verifier",
            "type": "pubkey"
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
            "name": "status",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "commitSettled",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "round",
            "type": "pubkey"
          },
          {
            "name": "verifier",
            "type": "pubkey"
          },
          {
            "name": "agreed",
            "docs": [
              "The reveal agreed with the final value."
            ],
            "type": "bool"
          },
          {
            "name": "reward",
            "docs": [
              "Reward credited to the verifier (its round's per-reveal allocation if it agreed)."
            ],
            "type": "u64"
          },
          {
            "name": "slashed",
            "docs": [
              "Stake moved to the treasury by a penalty (0 if none, or if the verifier had no stake left)."
            ],
            "type": "u64"
          },
          {
            "name": "penalized",
            "type": "bool"
          }
        ]
      }
    },
    {
      "name": "committed",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "round",
            "type": "pubkey"
          },
          {
            "name": "verifier",
            "type": "pubkey"
          },
          {
            "name": "commitment",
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
      "name": "config",
      "docs": [
        "`[\"config\"]`. Owns the stake vault, the reward vault and the treasury."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "authority",
            "type": "pubkey"
          },
          {
            "name": "mint",
            "docs": [
              "The one mint of the protocol: verifier stakes, feed bonds and the reward pool. On devnet it is the pm-AMM",
              "collateral mint, so market creator fees fund the pool directly."
            ],
            "type": "pubkey"
          },
          {
            "name": "params",
            "type": {
              "defined": {
                "name": "configParams"
              }
            }
          },
          {
            "name": "bump",
            "type": "u8"
          },
          {
            "name": "stakeVaultBump",
            "type": "u8"
          },
          {
            "name": "rewardVaultBump",
            "type": "u8"
          },
          {
            "name": "treasuryBump",
            "type": "u8"
          },
          {
            "name": "pendingAuthority",
            "docs": [
              "Proposed by the authority; becomes the authority when it accepts."
            ],
            "type": {
              "option": "pubkey"
            }
          }
        ]
      }
    },
    {
      "name": "configParams",
      "docs": [
        "Protocol parameters, set by the config authority. Rounds and feeds snapshot what they use, so a change applies",
        "to feeds registered and rounds opened afterwards."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "minStake",
            "docs": [
              "Stake a verifier needs beyond its exposure to commit (see `Verifier::exposure`)."
            ],
            "type": "u64"
          },
          {
            "name": "feedBond",
            "docs": [
              "Bond a feed creator deposits at registration; returned when the feed retires."
            ],
            "type": "u64"
          },
          {
            "name": "slashAmount",
            "docs": [
              "Stake moved to the treasury per penalty (capped at the remaining stake). At most `min_stake`. Snapshotted",
              "into each round."
            ],
            "type": "u64"
          },
          {
            "name": "quorum",
            "docs": [
              "Quorum given to new feeds."
            ],
            "type": "u8"
          },
          {
            "name": "tolerance",
            "docs": [
              "Tolerance given to new feeds."
            ],
            "type": {
              "defined": {
                "name": "tolerance"
              }
            }
          },
          {
            "name": "phases",
            "docs": [
              "Phase timing for new rounds."
            ],
            "type": {
              "defined": {
                "name": "phaseDurations"
              }
            }
          },
          {
            "name": "roundRetentionSecs",
            "docs": [
              "A settled round can be closed only this long after it settled (`Round::settled_at`). This is the window",
              "in which consumers (market programs, which resolve permissionlessly) must read it. At least",
              "`MIN_ROUND_RETENTION_SECS`; snapshotted into each round."
            ],
            "type": "u32"
          },
          {
            "name": "maxOpenLeadSecs",
            "docs": [
              "A round may open at most this long before its window starts."
            ],
            "type": "u32"
          },
          {
            "name": "allocationBps",
            "docs": [
              "Share of the reward vault's unallocated balance that a Final round of a rewarded feed allocates to its",
              "agreeing reveals, in basis points (1..=10000)."
            ],
            "type": "u16"
          }
        ]
      }
    },
    {
      "name": "configUpdated",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "params",
            "type": {
              "defined": {
                "name": "configParams"
              }
            }
          }
        ]
      }
    },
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
      "name": "feedHoursSet",
      "docs": [
        "The custodian changed the feed's operating hours (`Feed::hours`). Rounds already open keep running; windows from",
        "now on are operating by the new mask."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "feed",
            "type": "pubkey"
          },
          {
            "name": "previous",
            "type": "u32"
          },
          {
            "name": "hours",
            "type": "u32"
          }
        ]
      }
    },
    {
      "name": "feedRegistered",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "feed",
            "type": "pubkey"
          },
          {
            "name": "creator",
            "type": "pubkey"
          },
          {
            "name": "name",
            "type": "string"
          },
          {
            "name": "tag",
            "type": "string"
          },
          {
            "name": "specHash",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "specUri",
            "type": "string"
          },
          {
            "name": "cadenceSecs",
            "type": "u32"
          },
          {
            "name": "offsetSecs",
            "type": "u32"
          },
          {
            "name": "bond",
            "type": "u64"
          },
          {
            "name": "source",
            "type": {
              "defined": {
                "name": "sourceLocatorParts"
              }
            }
          },
          {
            "name": "sourceOperator",
            "type": "pubkey"
          },
          {
            "name": "hours",
            "docs": [
              "Operating hours (`Feed::hours`)."
            ],
            "type": "u32"
          }
        ]
      }
    },
    {
      "name": "feedRetired",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "feed",
            "type": "pubkey"
          },
          {
            "name": "bondReturned",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "feedRewardedSet",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "feed",
            "type": "pubkey"
          },
          {
            "name": "rewarded",
            "type": "bool"
          }
        ]
      }
    },
    {
      "name": "feedSourceOperatorSet",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "feed",
            "type": "pubkey"
          },
          {
            "name": "previous",
            "type": "pubkey"
          },
          {
            "name": "operator",
            "type": "pubkey"
          },
          {
            "name": "appointer",
            "docs": [
              "The custodian that appointed it."
            ],
            "type": "pubkey"
          }
        ]
      }
    },
    {
      "name": "feedSourceUpdated",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "feed",
            "type": "pubkey"
          },
          {
            "name": "previous",
            "type": {
              "defined": {
                "name": "sourceLocatorParts"
              }
            }
          },
          {
            "name": "source",
            "type": {
              "defined": {
                "name": "sourceLocatorParts"
              }
            }
          }
        ]
      }
    },
    {
      "name": "feedSpecUpdated",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "feed",
            "type": "pubkey"
          },
          {
            "name": "specHash",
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
            "name": "specUri",
            "type": "string"
          }
        ]
      }
    },
    {
      "name": "feedStatsEpochStarted",
      "docs": [
        "The feed started a new stats epoch (`Feed::start_stats_epoch`, on a new spec or new operating hours): its clean",
        "rounds, failures and hour-of-day histogram are reset, and rounds opened before are no longer recorded."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "feed",
            "type": "pubkey"
          },
          {
            "name": "statsEpoch",
            "type": "u32"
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
      "name": "feedTermsUpdated",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "feed",
            "type": "pubkey"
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
      "name": "outcome",
      "docs": [
        "A round's result. `Pending` until finalize. Read it with [`Round::outcome`]; it is stored as an",
        "[`OutcomeRecord`]."
      ],
      "type": {
        "kind": "enum",
        "variants": [
          {
            "name": "pending"
          },
          {
            "name": "final",
            "fields": [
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
              }
            ]
          },
          {
            "name": "failed",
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
      "name": "phaseDurations",
      "docs": [
        "Round timing, measured from the window start. Snapshotted into each Round as absolute deadlines."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "observeSecs",
            "docs": [
              "Window start → commits open. Covers the window, its post-roll, segment availability and the reading itself."
            ],
            "type": "u32"
          },
          {
            "name": "commitSecs",
            "docs": [
              "Length of the commit phase."
            ],
            "type": "u32"
          },
          {
            "name": "revealSecs",
            "docs": [
              "Length of the reveal phase."
            ],
            "type": "u32"
          }
        ]
      }
    },
    {
      "name": "revealed",
      "docs": [
        "What a verifier revealed. `status` is a `parallax_core::status::ReadingStatus` code; a non-ok status has value 0."
      ],
      "type": {
        "kind": "struct",
        "fields": [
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
            "name": "status",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "rewardPool",
      "docs": [
        "`[\"pool\"]`. Verifier rewards, allocated per round (see `crate::pool`). The reward vault",
        "([`reward_vault_address`]) holds `allocated` (owed to verifiers, not yet claimed) plus the unallocated rest",
        "(market fees and deposits waiting for the next Final round)."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "allocated",
            "docs": [
              "Allocated to agreeing verifiers and not yet paid out."
            ],
            "type": "u64"
          },
          {
            "name": "claimed",
            "docs": [
              "Lifetime tokens paid out."
            ],
            "type": "u64"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "rewardsClaimed",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "verifier",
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
      "name": "rewardsDeposited",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "depositor",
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
      "name": "roundClosed",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "round",
            "type": "pubkey"
          }
        ]
      }
    },
    {
      "name": "roundFinalized",
      "type": {
        "kind": "struct",
        "fields": [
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
            "name": "outcome",
            "type": {
              "defined": {
                "name": "outcome"
              }
            }
          },
          {
            "name": "revealCount",
            "type": "u16"
          },
          {
            "name": "agreeing",
            "docs": [
              "Agreeing reveals, and the reward allocated to each (0 unless Final)."
            ],
            "type": "u16"
          },
          {
            "name": "rewardPerAgreeing",
            "type": "u64"
          },
          {
            "name": "recorded",
            "docs": [
              "Whether the feed's statistics recorded it (the round's stats epoch is the feed's current one)."
            ],
            "type": "bool"
          }
        ]
      }
    },
    {
      "name": "roundOpened",
      "type": {
        "kind": "struct",
        "fields": [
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
            "name": "specHash",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "commitStart",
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
            "name": "source",
            "docs": [
              "The round's source snapshot (the feed's source at open)."
            ],
            "type": {
              "defined": {
                "name": "sourceLocatorParts"
              }
            }
          }
        ]
      }
    },
    {
      "name": "roundSourceSynced",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "round",
            "type": "pubkey"
          },
          {
            "name": "feed",
            "type": "pubkey"
          },
          {
            "name": "previous",
            "type": {
              "defined": {
                "name": "sourceLocatorParts"
              }
            }
          },
          {
            "name": "source",
            "type": {
              "defined": {
                "name": "sourceLocatorParts"
              }
            }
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
      "name": "treasuryWithdrawn",
      "type": {
        "kind": "struct",
        "fields": [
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
      "name": "verifier",
      "docs": [
        "`[\"verifier\", authority]`. The stake identity: commitments bind this account's address. The authority owns the",
        "stake and may rotate the operator; the operator signs commits and reveals."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "authority",
            "type": "pubkey"
          },
          {
            "name": "operator",
            "type": "pubkey"
          },
          {
            "name": "status",
            "type": {
              "defined": {
                "name": "verifierStatus"
              }
            }
          },
          {
            "name": "stake",
            "docs": [
              "Held in the stake vault."
            ],
            "type": "u64"
          },
          {
            "name": "exposure",
            "docs": [
              "Σ `slash_amount` of the rounds this verifier has unsettled commits in: the most its open commits can cost."
            ],
            "type": "u64"
          },
          {
            "name": "openCommits",
            "docs": [
              "Commits not yet settled."
            ],
            "type": "u32"
          },
          {
            "name": "roundsServed",
            "docs": [
              "Settled commits."
            ],
            "type": "u64"
          },
          {
            "name": "agreements",
            "docs": [
              "Settled commits that agreed with a final value."
            ],
            "type": "u64"
          },
          {
            "name": "slashes",
            "docs": [
              "Penalties applied, and the stake they moved to the reward pool."
            ],
            "type": "u64"
          },
          {
            "name": "slashed",
            "type": "u64"
          },
          {
            "name": "pendingRewards",
            "docs": [
              "Rewards credited from settled commits and not yet claimed."
            ],
            "type": "u64"
          },
          {
            "name": "claimed",
            "docs": [
              "Lifetime rewards claimed."
            ],
            "type": "u64"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "verifierStakeChanged",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "verifier",
            "type": "pubkey"
          },
          {
            "name": "authority",
            "type": "pubkey"
          },
          {
            "name": "operator",
            "type": "pubkey"
          },
          {
            "name": "stake",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "verifierStatus",
      "docs": [
        "Admission of a verifier to rounds. Registration is open (with stake); committing needs approval by the config",
        "authority. Permissionless admission against real-value stake is post-hackathon; anyone can rerun and check",
        "readings off-chain regardless."
      ],
      "type": {
        "kind": "enum",
        "variants": [
          {
            "name": "pending"
          },
          {
            "name": "approved"
          },
          {
            "name": "revoked"
          }
        ]
      }
    },
    {
      "name": "verifierStatusChanged",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "verifier",
            "type": "pubkey"
          },
          {
            "name": "status",
            "type": {
              "defined": {
                "name": "verifierStatus"
              }
            }
          }
        ]
      }
    }
  ]
};
