# @parallax/engine

The counting engine: one window of a camera feed in, one Reading out. It fetches the window's HLS segments, decodes
them with a pinned decoder, runs the pinned detector model, tracks vehicles, and counts crossings of the spec's line.
It also holds the view check (`sobel_orientation_v1` identity, `edge_alignment_v1` aim) and its calibration
(`calibration/`, rules in [TRACKER-DECISIONS.md](TRACKER-DECISIONS.md)).

The `parallax` CLI reruns any counted minute from the repo root:

```sh
bun run parallax read --spec specs/<hash>.json --start <window start, ISO UTC> --source youtube:<video id>
bun test        # from this folder
```
