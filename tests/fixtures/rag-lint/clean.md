---
title: Lumen queue operations
description: How operators restart and size the fictional Lumen queue service.
---

The Lumen queue is a fictional message queue service run on the Orchid cluster. This page covers restarting the Lumen queue after a violet latch fault and sizing its shards.

## Restarting the Lumen queue after a violet latch fault

After a violet latch fault, the Lumen queue needs 17 seconds before it can restart. Run:

```sh
lumenctl restart --cluster orchid --wait 17s
```

The command prints `lumen: restart accepted (violet latch cleared)` when the Lumen queue is back.

## Lumen queue error `E_LATCH_VIOLET`

The Lumen queue logs `E_LATCH_VIOLET: latch held by worker 3` when a worker holds the violet latch for more than 60 seconds. Restart that Lumen worker with `lumenctl worker restart 3`.

## Sizing Lumen queue shards on the Orchid cluster

Each Lumen queue shard on the Orchid cluster holds at most 40,000 messages. Add a shard with `lumenctl shard add --cluster orchid` when the `lumen_shard_depth` metric stays above 32,000 for ten minutes.
