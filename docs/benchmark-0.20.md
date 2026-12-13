# Tether 0.20 working-tree benchmarks

## Integrated candidate on Windows, Node v26.8.1

[M] Five alternating runs per revision with `node scripts/bench-tui.js --compare-head`
against 37c4575. Each entry gives the median and observed range. Us means microseconds.
RSS is process resident memory. Neither these short idle samples nor the CLI help
startup measurements establish long-running server resource usage.

| Metric | HEAD | Candidate |
|---|---:|---:|
| warmUs | 1.2731 (1.183–1.4341) | 3.20475 (3.02975–3.32865) |
| warmBytes | 163 (163–163) | 45 (45–45) |
| noopUs | 0.2149 (0.2061–0.2596) | 0.09105 (0.0899–0.09545) |
| noopBytes | 0 (0–0) | 0 (0–0) |
| multiUs | 1.7924 (1.76595–1.845) | 12.5166 (11.6677–13.34535) |
| multiBytes | 1351 (1351–1351) | 93 (93–93) |
| asciiUs | 0.51115 (0.4486–0.53385) | 1.4446 (1.40125–1.54445) |
| asciiBytes | 91 (91–91) | 8 (8–8) |
| unicodeUs | 0.4684 (0.4587–0.48635) | 1.48895 (1.4646–1.54855) |
| unicodeBytes | 93 (93–93) | 10 (10–10) |
| styledUs | 0.4342 (0.42205–0.4999) | 5.4397 (4.97075–5.594) |
| styledBytes | 100 (100–100) | 17 (17–17) |
| browserUs | 46.9265 (46.2975–48.9955) | 85.504 (82.9175–85.977) |
| moduleLoadMs | 18.086 (17.7011–18.9476) | 22.227 (21.7549–23.3428) |
| renderPerFrameMs | 0.06695 (0.06487–0.0686) | 0.05551 (0.05103–0.05693) |
| frameBytes | 2904 (2904–2904) | 2865 (2865–2865) |
| fullRedrawBytes | 3058 (3058–3058) | 3019 (3019–3019) |
| diffRedrawBytes | 163 (163–163) | 45 (45–45) |
| diffRedrawMs | 0.0135 (0.0124–0.0152) | 0.1377 (0.13–0.1449) |
| noopRedrawBytes | 0 (0–0) | 0 (0–0) |
| blockFullBytes | 3058 (3058–3058) | 3019 (3019–3019) |
| blockDiffBytes | 163 (163–163) | 45 (45–45) |
| blockNoopBytes | 0 (0–0) | 0 (0–0) |
| cpuMsPer500 | 46 (31–78) | 31 (16–77) |
| memDeltaKb | 1568.00781 (1509.42969–1866.00781) | 1087.25781 (1013.21094–1143.74219) |
| idleHandleDelta | 0 (0–0) | 0 (0–0) |
| idleTimerDelta | 0 (0–0) | 0 (0–0) |
| notifCycleMs | 1.4608 (1.3797–1.603) | 1.5088 (1.4759–1.6665) |
| sessionTrackMs | 2.8698 (2.7105–3.8299) | 3.1673 (3.0314–3.2305) |
| oauthWrites | 5 (5–5) | 5 (5–5) |
| mcpLatencyMs | 1.04476 (1.01084–1.09056) | 1.06579 (1.00991–1.08237) |
| mcpThroughputRps | 957.15579 (916.96009–989.28016) | 938.27114 (923.89848–990.18724) |
| idleCpuMs | 0 (0–0) | 0 (0–0) |
| rssBytes | 77701120 (77021184–78872576) | 77791232 (77389824–78458880) |
| helpMs | 74.7835 (73.0645–90.3151) | 75.0909 (73.8889–76.293) |

[I] The first differential write includes cold parsing and JIT costs. Warmed rows still
cost more than baseline. The common path checks equal-length prefixes and suffixes,
reconstructs the preceding SGR state and emits just the changed span when cell boundaries
are known. Changes inside escape sequences and complex graphemes can still require two
cell arrays. The styled workload changes both color and text and has a larger cost than
plain ASCII. This trades CPU for fewer terminal bytes. Browser navigation also costs more.
Identical frames emit zero bytes. The first-write median is lower than the earlier
0.3034 ms observation, but remains well above HEAD. No physical latency claim follows.

<details><summary>Raw run data in execution order specified by order</summary>

~~~json
{
 "order": [
  "head",
  "candidate",
  "candidate",
  "head",
  "head",
  "candidate",
  "candidate",
  "head",
  "head",
  "candidate"
 ],
 "runs": {
  "candidate": [
   {
    "warmUs": 3.204750000000047,
    "warmBytes": 45,
    "noopUs": 0.09104999999999563,
    "noopBytes": 0,
    "multiUs": 12.516599999999983,
    "multiBytes": 93,
    "asciiUs": 1.4332999999999743,
    "asciiBytes": 8,
    "unicodeUs": 1.4762999999999806,
    "unicodeBytes": 10,
    "styledUs": 5.341349999999976,
    "styledBytes": 17,
    "browserUs": 82.91749999999979,
    "moduleLoadMs": 22.629799999999996,
    "renderPerFrameMs": 0.05476980000000002,
    "frameBytes": 2865,
    "fullRedrawBytes": 3019,
    "diffRedrawBytes": 45,
    "diffRedrawMs": 0.12999999999999545,
    "noopRedrawBytes": 0,
    "blockFullBytes": 3019,
    "blockDiffBytes": 45,
    "blockNoopBytes": 0,
    "cpuMsPer500": 77,
    "memDeltaKb": 1122.4765625,
    "idleHandleDelta": 0,
    "idleTimerDelta": 0,
    "notifCycleMs": 1.5880999999999972,
    "sessionTrackMs": 3.1884000000000015,
    "oauthWrites": 5,
    "mcpLatencyMs": 1.0680960000000002,
    "mcpThroughputRps": 936.2454311222959,
    "idleCpuMs": 0,
    "rssBytes": 77389824,
    "helpMs": 76.29300000000012
   },
   {
    "warmUs": 3.0297499999999786,
    "warmBytes": 45,
    "noopUs": 0.09399999999999409,
    "noopBytes": 0,
    "multiUs": 11.667699999999968,
    "multiBytes": 93,
    "asciiUs": 1.4012500000000045,
    "asciiBytes": 8,
    "unicodeUs": 1.4646000000000186,
    "unicodeBytes": 10,
    "styledUs": 5.519450000000006,
    "styledBytes": 17,
    "browserUs": 83.91750000000002,
    "moduleLoadMs": 22.227,
    "renderPerFrameMs": 0.05551300000000001,
    "frameBytes": 2865,
    "fullRedrawBytes": 3019,
    "diffRedrawBytes": 45,
    "diffRedrawMs": 0.13769999999999527,
    "noopRedrawBytes": 0,
    "blockFullBytes": 3019,
    "blockDiffBytes": 45,
    "blockNoopBytes": 0,
    "cpuMsPer500": 31,
    "memDeltaKb": 1079.8125,
    "idleHandleDelta": 0,
    "idleTimerDelta": 0,
    "notifCycleMs": 1.4758999999999958,
    "sessionTrackMs": 3.105099999999993,
    "oauthWrites": 5,
    "mcpLatencyMs": 1.0823699999999996,
    "mcpThroughputRps": 923.8984820347944,
    "idleCpuMs": 0,
    "rssBytes": 78458880,
    "helpMs": 75.09089999999969
   },
   {
    "warmUs": 3.2095999999999663,
    "warmBytes": 45,
    "noopUs": 0.09545000000002801,
    "noopBytes": 0,
    "multiUs": 12.116749999999968,
    "multiBytes": 93,
    "asciiUs": 1.455099999999959,
    "asciiBytes": 8,
    "unicodeUs": 1.4889499999999884,
    "unicodeBytes": 10,
    "styledUs": 5.439700000000016,
    "styledBytes": 17,
    "browserUs": 85.97700000000032,
    "moduleLoadMs": 21.8245,
    "renderPerFrameMs": 0.05103259999999999,
    "frameBytes": 2865,
    "fullRedrawBytes": 3019,
    "diffRedrawBytes": 45,
    "diffRedrawMs": 0.1418999999999926,
    "noopRedrawBytes": 0,
    "blockFullBytes": 3019,
    "blockDiffBytes": 45,
    "blockNoopBytes": 0,
    "cpuMsPer500": 16,
    "memDeltaKb": 1087.2578125,
    "idleHandleDelta": 0,
    "idleTimerDelta": 0,
    "notifCycleMs": 1.4908000000000072,
    "sessionTrackMs": 3.031400000000005,
    "oauthWrites": 5,
    "mcpLatencyMs": 1.00991,
    "mcpThroughputRps": 990.1872444079174,
    "idleCpuMs": 0,
    "rssBytes": 78241792,
    "helpMs": 74.64330000000064
   },
   {
    "warmUs": 3.166150000000016,
    "warmBytes": 45,
    "noopUs": 0.08990000000000009,
    "noopBytes": 0,
    "multiUs": 12.695499999999981,
    "multiBytes": 93,
    "asciiUs": 1.5444499999999834,
    "asciiBytes": 8,
    "unicodeUs": 1.5485499999999774,
    "unicodeBytes": 10,
    "styledUs": 4.970750000000009,
    "styledBytes": 17,
    "browserUs": 85.71300000000008,
    "moduleLoadMs": 21.7549,
    "renderPerFrameMs": 0.056313199999999994,
    "frameBytes": 2865,
    "fullRedrawBytes": 3019,
    "diffRedrawBytes": 45,
    "diffRedrawMs": 0.1449000000000069,
    "noopRedrawBytes": 0,
    "blockFullBytes": 3019,
    "blockDiffBytes": 45,
    "blockNoopBytes": 0,
    "cpuMsPer500": 31,
    "memDeltaKb": 1143.7421875,
    "idleHandleDelta": 0,
    "idleTimerDelta": 0,
    "notifCycleMs": 1.6664999999999992,
    "sessionTrackMs": 3.230499999999992,
    "oauthWrites": 5,
    "mcpLatencyMs": 1.063784,
    "mcpThroughputRps": 940.04045934137,
    "idleCpuMs": 0,
    "rssBytes": 77684736,
    "helpMs": 75.1243000000004
   },
   {
    "warmUs": 3.328649999999982,
    "warmBytes": 45,
    "noopUs": 0.0905999999999949,
    "noopBytes": 0,
    "multiUs": 13.345349999999996,
    "multiBytes": 93,
    "asciiUs": 1.44459999999998,
    "asciiBytes": 8,
    "unicodeUs": 1.5114500000000248,
    "unicodeBytes": 10,
    "styledUs": 5.594000000000051,
    "styledBytes": 17,
    "browserUs": 85.50400000000025,
    "moduleLoadMs": 23.342800000000004,
    "renderPerFrameMs": 0.056928,
    "frameBytes": 2865,
    "fullRedrawBytes": 3019,
    "diffRedrawBytes": 45,
    "diffRedrawMs": 0.13599999999999568,
    "noopRedrawBytes": 0,
    "blockFullBytes": 3019,
    "blockDiffBytes": 45,
    "blockNoopBytes": 0,
    "cpuMsPer500": 47,
    "memDeltaKb": 1013.2109375,
    "idleHandleDelta": 0,
    "idleTimerDelta": 0,
    "notifCycleMs": 1.5087999999999937,
    "sessionTrackMs": 3.1672999999999973,
    "oauthWrites": 5,
    "mcpLatencyMs": 1.0657899999999998,
    "mcpThroughputRps": 938.2711415944982,
    "idleCpuMs": 0,
    "rssBytes": 77791232,
    "helpMs": 73.88889999999992
   }
  ],
  "head": [
   {
    "warmUs": 1.3967499999999973,
    "warmBytes": 163,
    "noopUs": 0.20609999999999218,
    "noopBytes": 0,
    "multiUs": 1.7923999999999864,
    "multiBytes": 1351,
    "asciiUs": 0.448599999999999,
    "asciiBytes": 91,
    "unicodeUs": 0.46035000000000537,
    "unicodeBytes": 93,
    "styledUs": 0.48225000000002183,
    "styledBytes": 100,
    "browserUs": 48.995500000000334,
    "moduleLoadMs": 18.613400000000002,
    "renderPerFrameMs": 0.0669486,
    "frameBytes": 2904,
    "fullRedrawBytes": 3058,
    "diffRedrawBytes": 163,
    "diffRedrawMs": 0.013499999999993406,
    "noopRedrawBytes": 0,
    "blockFullBytes": 3058,
    "blockDiffBytes": 163,
    "blockNoopBytes": 0,
    "cpuMsPer500": 46,
    "memDeltaKb": 1568.0078125,
    "idleHandleDelta": 0,
    "idleTimerDelta": 0,
    "notifCycleMs": 1.4607999999999919,
    "sessionTrackMs": 2.7275999999999954,
    "oauthWrites": 5,
    "mcpLatencyMs": 1.0905599999999998,
    "mcpThroughputRps": 916.9600938967138,
    "idleCpuMs": 0,
    "rssBytes": 78368768,
    "helpMs": 90.31510000000003
   },
   {
    "warmUs": 1.4341000000000008,
    "warmBytes": 163,
    "noopUs": 0.2595999999999776,
    "noopBytes": 0,
    "multiUs": 1.7983499999999708,
    "multiBytes": 1351,
    "asciiUs": 0.48869999999999436,
    "asciiBytes": 91,
    "unicodeUs": 0.45870000000002165,
    "unicodeBytes": 93,
    "styledUs": 0.4275000000000091,
    "styledBytes": 100,
    "browserUs": 46.297500000000014,
    "moduleLoadMs": 18.947599999999998,
    "renderPerFrameMs": 0.0648734,
    "frameBytes": 2904,
    "fullRedrawBytes": 3058,
    "diffRedrawBytes": 163,
    "diffRedrawMs": 0.015199999999992997,
    "noopRedrawBytes": 0,
    "blockFullBytes": 3058,
    "blockDiffBytes": 163,
    "blockNoopBytes": 0,
    "cpuMsPer500": 47,
    "memDeltaKb": 1866.0078125,
    "idleHandleDelta": 0,
    "idleTimerDelta": 0,
    "notifCycleMs": 1.4634000000000071,
    "sessionTrackMs": 2.869799999999998,
    "oauthWrites": 5,
    "mcpLatencyMs": 1.0108360000000003,
    "mcpThroughputRps": 989.2801601842433,
    "idleCpuMs": 0,
    "rssBytes": 77524992,
    "helpMs": 74.33730000000014
   },
   {
    "warmUs": 1.1830000000000496,
    "warmBytes": 163,
    "noopUs": 0.21219999999999573,
    "noopBytes": 0,
    "multiUs": 1.8450000000000273,
    "multiBytes": 1351,
    "asciiUs": 0.5338499999999726,
    "asciiBytes": 91,
    "unicodeUs": 0.47724999999996953,
    "unicodeBytes": 93,
    "styledUs": 0.4341999999999757,
    "styledBytes": 100,
    "browserUs": 47.00049999999976,
    "moduleLoadMs": 17.957399999999996,
    "renderPerFrameMs": 0.0668614,
    "frameBytes": 2904,
    "fullRedrawBytes": 3058,
    "diffRedrawBytes": 163,
    "diffRedrawMs": 0.012399999999999523,
    "noopRedrawBytes": 0,
    "blockFullBytes": 3058,
    "blockDiffBytes": 163,
    "blockNoopBytes": 0,
    "cpuMsPer500": 31,
    "memDeltaKb": 1544.3359375,
    "idleHandleDelta": 0,
    "idleTimerDelta": 0,
    "notifCycleMs": 1.4407999999999959,
    "sessionTrackMs": 2.710499999999996,
    "oauthWrites": 5,
    "mcpLatencyMs": 1.044762,
    "mcpThroughputRps": 957.155792419709,
    "idleCpuMs": 0,
    "rssBytes": 77701120,
    "helpMs": 74.78350000000046
   },
   {
    "warmUs": 1.2670999999999708,
    "warmBytes": 163,
    "noopUs": 0.2149000000000001,
    "noopBytes": 0,
    "multiUs": 1.7847999999999615,
    "multiBytes": 1351,
    "asciiUs": 0.5111500000000433,
    "asciiBytes": 91,
    "unicodeUs": 0.486349999999959,
    "unicodeBytes": 93,
    "styledUs": 0.49989999999996826,
    "styledBytes": 100,
    "browserUs": 46.926500000000146,
    "moduleLoadMs": 17.7011,
    "renderPerFrameMs": 0.06832839999999998,
    "frameBytes": 2904,
    "fullRedrawBytes": 3058,
    "diffRedrawBytes": 163,
    "diffRedrawMs": 0.013199999999997658,
    "noopRedrawBytes": 0,
    "blockFullBytes": 3058,
    "blockDiffBytes": 163,
    "blockNoopBytes": 0,
    "cpuMsPer500": 78,
    "memDeltaKb": 1658.53125,
    "idleHandleDelta": 0,
    "idleTimerDelta": 0,
    "notifCycleMs": 1.3796999999999997,
    "sessionTrackMs": 3.829899999999995,
    "oauthWrites": 5,
    "mcpLatencyMs": 1.063314,
    "mcpThroughputRps": 940.455970672821,
    "idleCpuMs": 0,
    "rssBytes": 78872576,
    "helpMs": 75.19999999999982
   },
   {
    "warmUs": 1.2730999999999995,
    "warmBytes": 163,
    "noopUs": 0.21820000000002437,
    "noopBytes": 0,
    "multiUs": 1.7659499999999753,
    "multiBytes": 1351,
    "asciiUs": 0.5187500000000114,
    "asciiBytes": 91,
    "unicodeUs": 0.468400000000031,
    "unicodeBytes": 93,
    "styledUs": 0.4220500000000129,
    "styledBytes": 100,
    "browserUs": 46.872999999999934,
    "moduleLoadMs": 18.086000000000002,
    "renderPerFrameMs": 0.0685994,
    "frameBytes": 2904,
    "fullRedrawBytes": 3058,
    "diffRedrawBytes": 163,
    "diffRedrawMs": 0.014399999999994861,
    "noopRedrawBytes": 0,
    "blockFullBytes": 3058,
    "blockDiffBytes": 163,
    "blockNoopBytes": 0,
    "cpuMsPer500": 31,
    "memDeltaKb": 1509.4296875,
    "idleHandleDelta": 0,
    "idleTimerDelta": 0,
    "notifCycleMs": 1.6030000000000086,
    "sessionTrackMs": 2.9487000000000023,
    "oauthWrites": 5,
    "mcpLatencyMs": 1.0198720000000003,
    "mcpThroughputRps": 980.5152019076901,
    "idleCpuMs": 0,
    "rssBytes": 77021184,
    "helpMs": 73.06450000000041
   }
  ]
 }
}
~~~

</details>

## Earlier development measurements

## Protocol

[M] Windows, Node v26.8.1. A was a clean archive of `37c4575` (0.19.1), B was the
uncommitted 0.20.0 candidate. Both used the same corrected candidate harness. The original
benchmark script on both sides had a misplaced closing brace after session shutdown.
The worker now checks readiness before closing the session once.

Each letter in **AB BA AB BA AB** launched a fresh process for
`node scripts/bench-tui.js --worker <absolute-source-directory>`, then a separately timed
`node tether.js --help` from the same source directory. Both used throwaway Tether state and
a temporary user profile. The harness's `--compare-head` mode follows the same alternating
order when HEAD is the intended baseline. The threshold for flagging a difference was the
larger of the baseline range and 5% of its median. These are local measurements.

- [M] All ten workers completed without assertion failures. Each rendered 500 colored 120×18
  Home frames and checked that one changed event altered exactly one row. Fullscreen and
  overlay measurements used an in-memory stream. Each CLI process returned its expected
  version and setup help.
- [M] Each worker completed 50 sequential authenticated loopback MCP `list_projects`
  calls, validating the HTTP status, reply ID and project name. Throughput is the reciprocal
  of mean latency. The session and notification tests used 1,000 and 500 cycles respectively.
  OAuth writes cover 200 simulated touches followed by a flush.
- [M] CPU and heap deltas cover 500 render calls. Heap deltas are affected by garbage
  collection. Idle CPU covers a 500 ms quiet period after the HTTP server closed.
  RSS is the resident worker size after that period. Handle and timer deltas span the
  notifier and session tests. Zero measured CPU can reflect timer resolution.
- [M] `test/screen.test.js`, filtered to “authenticated activity updates”, passed separately.
  Three activity events wrote new event descriptions without writing unchanged Last Active
  cells. The fake clock advanced to 1m Ago and the next event restored Now.

## Final run after the width fast path

[M] The same alternating protocol ran again after optimizing shared cell widths.
All ten workers passed. Use these figures for the revised candidate.

| Metric | Baseline median [min, max] | Candidate median [min, max] | Beyond threshold |
|---|---:|---:|---|
| helpMs | 78.3452 [75.9255, 84.59] | 76.2177 [72.9727, 83.0863] | No |
| moduleLoadMs | 20.1708 [19.7016, 20.9733] | 20.7445 [20.0859, 23.0459] | No |
| renderPerFrameMs | 0.07899 [0.07151, 0.09993] | 0.05368 [0.05164, 0.06325] | No |
| frameBytes | 2904 [2904, 2904] | 2865 [2865, 2865] | No |
| fullRedrawBytes | 3058 [3058, 3058] | 3019 [3019, 3019] | No |
| diffRedrawBytes | 163 [163, 163] | 45 [45, 45] | Lower |
| diffRedrawMs | 0.0134 [0.013, 0.0141] | 0.3034 [0.2944, 0.4354] | Higher |
| noopRedrawBytes | 0 [0, 0] | 0 [0, 0] | No |
| blockFullBytes | 3058 [3058, 3058] | 3019 [3019, 3019] | No |
| blockDiffBytes | 163 [163, 163] | 45 [45, 45] | Lower |
| blockNoopBytes | 0 [0, 0] | 0 [0, 0] | No |
| cpuMsPer500 | 47 [31, 94] | 31 [16, 32] | No |
| memDeltaKb | 1586.10156 [1532.8125, 1750.78906] | 1098.17188 [1049.6875, 1137.80469] | Lower |
| idleHandleDelta | 0 [0, 0] | 0 [0, 0] | No |
| idleTimerDelta | 0 [0, 0] | 0 [0, 0] | No |
| notifCycleMs | 1.6092 [1.4461, 1.7882] | 1.4401 [1.3666, 2.4547] | No |
| sessionTrackMs | 2.9571 [2.7778, 3.8834] | 3.2887 [3.0853, 5.5371] | No |
| oauthWrites | 5 [5, 5] | 5 [5, 5] | No |
| mcpLatencyMs | 1.21852 [1.02689, 1.47497] | 1.1697 [1.03135, 1.3192] | No |
| mcpThroughputRps | 820.66635 [677.98081, 973.81414] | 854.92299 [758.03747, 969.59919] | No |
| idleCpuMs | 0 [0, 0] | 0 [0, 0] | No |
| rssBytes | 67846144 [67678208, 68050944] | 67571712 [67465216, 68239360] | No |

[M] Home layout time, render CPU and RSS were within the decision threshold.
One changed row still cost 0.3034 ms to diff at the median compared with 0.0134 ms
on the baseline. The candidate sent 45 bytes and the baseline sent 163. Identical
frames sent zero bytes. The sum of the layout and first diff medians was about
0.357 ms on the candidate and 0.092 ms on the baseline.

## Initial run before the width fast path

[M] Values below are medians and ranges. The raw JSON lines retain full precision.

| Metric | Baseline median [min, max] | Candidate median [min, max] | Beyond threshold |
|---|---:|---:|---|
| helpMs | 83.2507 [79.6122, 88.1129] | 71.3783 [68.9071, 78.4293] | Lower |
| moduleLoadMs | 19.2364 [18.4419, 20.0359] | 21.3459 [20.9189, 24.1137] | Higher |
| renderPerFrameMs | 0.0746 [0.06848, 0.08064] | 0.3308 [0.31768, 0.3474] | Higher |
| frameBytes | 2904 [2904, 2904] | 2865 [2865, 2865] | No |
| fullRedrawBytes | 3058 [3058, 3058] | 3019 [3019, 3019] | No |
| diffRedrawBytes | 163 [163, 163] | 45 [45, 45] | Lower |
| diffRedrawMs | 0.0135 [0.0132, 0.0228] | 0.291 [0.2684, 0.3278] | Higher |
| noopRedrawBytes | 0 [0, 0] | 0 [0, 0] | No |
| blockFullBytes | 3058 [3058, 3058] | 3019 [3019, 3019] | No |
| blockDiffBytes | 163 [163, 163] | 45 [45, 45] | Lower |
| blockNoopBytes | 0 [0, 0] | 0 [0, 0] | No |
| cpuMsPer500 | 31 [31, 78] | 188 [172, 219] | Higher |
| memDeltaKb | 1622.55469 [1498.02344, 1747.80469] | 3798.34375 [1829.98438, 3939.91406] | Higher |
| idleHandleDelta | 0 [0, 0] | 0 [0, 0] | No |
| idleTimerDelta | 0 [0, 0] | 0 [0, 0] | No |
| notifCycleMs | 1.5159 [1.4781, 1.6202] | 1.5296 [1.3992, 1.8201] | No |
| sessionTrackMs | 2.9732 [2.9518, 3.3849] | 3.3747 [3.1241, 3.9732] | No |
| oauthWrites | 5 [5, 5] | 5 [5, 5] | No |
| mcpLatencyMs | 1.15025 [1.05178, 1.20381] | 1.07623 [1.0606, 1.31842] | No |
| mcpThroughputRps | 869.37925 [830.69449, 950.76736] | 929.16596 [758.48594, 942.85897] | No |
| idleCpuMs | 0 [0, 0] | 0 [0, 0] | No |
| rssBytes | 67928064 [67497984, 68239360] | 72642560 [72105984, 73437184] | Higher |

[M] Home construction and the first one-row diff together took about 0.622 ms on the
candidate versus 0.088 ms on the baseline, adding the two medians. The candidate sent
118 fewer bytes for that change. Both writers emitted zero bytes for identical frames.
MCP latency and throughput differences stayed within the threshold. Render CPU and
resident memory increased. CLI help completed sooner in this sample.

[I] Per-cell grapheme and style handling is a plausible source of extra CPU work, but these
runs did not isolate its contribution. The timing excludes terminal display latency.
The measurements cover help startup, a quiet worker and local HTTP, leaving cold Hub startup,
steady-state Hub idle CPU, physical terminal flashing and WAN latency unverified. The working
tree may change after this measurement. Repeat on the exact release commit before making
release performance claims.

## Discovery

[M] A separate isolated fixture contained 24 immediate child directories, each with a
`go.mod`. After priming one cache, the same alternating order compared a fresh cache
with reuse. Timing covered the awaited `discover([root], { cache })` call. The counts
include calls to `lstatSync`, `statSync`, `opendirSync`, `existsSync`, `readFileSync` and
`realpathSync.native`. Directory stream reads and OS-internal operations were not counted.

| Cache | Five runs (ms) | Median [min, max] (ms) | Counted calls per run |
|---|---|---|---:|
| Fresh | 12.576, 12.765, 11.418, 14.055, 11.960 | 12.576 [11.418, 14.055] | 224 |
| Reused | 0.673, 0.573, 0.657, 0.813, 0.603 | 0.657 [0.573, 0.813] | 25 |

This compares two candidate code paths. The baseline has no equivalent automatic classifier.
The fixture excludes network volumes, final locked revalidation and interactive time spent
reviewing folders. Membership and cancellation are covered separately by `test/discovery.test.js`.

## Raw worker and help measurements after the width fast path

```jsonl
{"side":"A","helpMs":78.34519999999998,"moduleLoadMs":19.701600000000003,"renderPerFrameMs":0.0715124,"frameBytes":2904,"fullRedrawBytes":3058,"diffRedrawBytes":163,"diffRedrawMs":0.013599999999996726,"noopRedrawBytes":0,"blockFullBytes":3058,"blockDiffBytes":163,"blockNoopBytes":0,"cpuMsPer500":47,"memDeltaKb":1532.8125,"idleHandleDelta":0,"idleTimerDelta":0,"notifCycleMs":1.5696999999999974,"sessionTrackMs":2.777799999999999,"oauthWrites":5,"mcpLatencyMs":1.0268900000000003,"mcpThroughputRps":973.8141378336528,"idleCpuMs":0,"rssBytes":67846144}
{"side":"B","helpMs":72.97270000000003,"moduleLoadMs":20.744500000000002,"renderPerFrameMs":0.05474540000000001,"frameBytes":2865,"fullRedrawBytes":3019,"diffRedrawBytes":45,"diffRedrawMs":0.30339999999999634,"noopRedrawBytes":0,"blockFullBytes":3019,"blockDiffBytes":45,"blockNoopBytes":0,"cpuMsPer500":31,"memDeltaKb":1085.8671875,"idleHandleDelta":0,"idleTimerDelta":0,"notifCycleMs":1.7812000000000126,"sessionTrackMs":3.1988000000000056,"oauthWrites":5,"mcpLatencyMs":1.085926,"mcpThroughputRps":920.8730613319876,"idleCpuMs":0,"rssBytes":67473408}
{"side":"B","helpMs":82.58339999999998,"moduleLoadMs":20.085900000000002,"renderPerFrameMs":0.051639,"frameBytes":2865,"fullRedrawBytes":3019,"diffRedrawBytes":45,"diffRedrawMs":0.2960999999999956,"noopRedrawBytes":0,"blockFullBytes":3019,"blockDiffBytes":45,"blockNoopBytes":0,"cpuMsPer500":16,"memDeltaKb":1118.0859375,"idleHandleDelta":0,"idleTimerDelta":0,"notifCycleMs":1.4238,"sessionTrackMs":3.0853000000000037,"oauthWrites":5,"mcpLatencyMs":1.031354,"mcpThroughputRps":969.5991870880415,"idleCpuMs":0,"rssBytes":67571712}
{"side":"A","helpMs":84.59000000000015,"moduleLoadMs":20.9733,"renderPerFrameMs":0.0999256,"frameBytes":2904,"fullRedrawBytes":3058,"diffRedrawBytes":163,"diffRedrawMs":0.014099999999999113,"noopRedrawBytes":0,"blockFullBytes":3058,"blockDiffBytes":163,"blockNoopBytes":0,"cpuMsPer500":47,"memDeltaKb":1541.625,"idleHandleDelta":0,"idleTimerDelta":0,"notifCycleMs":1.7882000000000033,"sessionTrackMs":3.791399999999996,"oauthWrites":5,"mcpLatencyMs":1.4749679999999996,"mcpThroughputRps":677.9808104311418,"idleCpuMs":0,"rssBytes":68050944}
{"side":"A","helpMs":76.02100000000019,"moduleLoadMs":20.170800000000003,"renderPerFrameMs":0.07970239999999999,"frameBytes":2904,"fullRedrawBytes":3058,"diffRedrawBytes":163,"diffRedrawMs":0.013199999999997658,"noopRedrawBytes":0,"blockFullBytes":3058,"blockDiffBytes":163,"blockNoopBytes":0,"cpuMsPer500":94,"memDeltaKb":1750.7890625,"idleHandleDelta":0,"idleTimerDelta":0,"notifCycleMs":1.6092000000000013,"sessionTrackMs":2.8887,"oauthWrites":5,"mcpLatencyMs":1.2185219999999999,"mcpThroughputRps":820.6663482481237,"idleCpuMs":0,"rssBytes":67923968}
{"side":"B","helpMs":76.21770000000015,"moduleLoadMs":21.420199999999998,"renderPerFrameMs":0.05368080000000002,"frameBytes":2865,"fullRedrawBytes":3019,"diffRedrawBytes":45,"diffRedrawMs":0.2944000000000102,"noopRedrawBytes":0,"blockFullBytes":3019,"blockDiffBytes":45,"blockNoopBytes":0,"cpuMsPer500":31,"memDeltaKb":1098.171875,"idleHandleDelta":0,"idleTimerDelta":0,"notifCycleMs":1.3666000000000054,"sessionTrackMs":3.2887000000000057,"oauthWrites":5,"mcpLatencyMs":1.169696,"mcpThroughputRps":854.9229885371925,"idleCpuMs":0,"rssBytes":68239360}
{"side":"B","helpMs":83.08629999999994,"moduleLoadMs":20.529099999999996,"renderPerFrameMs":0.05349980000000001,"frameBytes":2865,"fullRedrawBytes":3019,"diffRedrawBytes":45,"diffRedrawMs":0.30349999999999966,"noopRedrawBytes":0,"blockFullBytes":3019,"blockDiffBytes":45,"blockNoopBytes":0,"cpuMsPer500":31,"memDeltaKb":1137.8046875,"idleHandleDelta":0,"idleTimerDelta":0,"notifCycleMs":1.440100000000001,"sessionTrackMs":3.7028999999999996,"oauthWrites":5,"mcpLatencyMs":1.218512,"mcpThroughputRps":820.6730832359468,"idleCpuMs":0,"rssBytes":67465216}
{"side":"A","helpMs":75.92550000000028,"moduleLoadMs":20.310799999999997,"renderPerFrameMs":0.07898820000000001,"frameBytes":2904,"fullRedrawBytes":3058,"diffRedrawBytes":163,"diffRedrawMs":0.013399999999990087,"noopRedrawBytes":0,"blockFullBytes":3058,"blockDiffBytes":163,"blockNoopBytes":0,"cpuMsPer500":63,"memDeltaKb":1602.7578125,"idleHandleDelta":0,"idleTimerDelta":0,"notifCycleMs":1.446099999999987,"sessionTrackMs":2.957099999999997,"oauthWrites":5,"mcpLatencyMs":1.0752019999999995,"mcpThroughputRps":930.0577937913066,"idleCpuMs":0,"rssBytes":67788800}
{"side":"A","helpMs":82.75849999999991,"moduleLoadMs":19.774700000000003,"renderPerFrameMs":0.07524440000000002,"frameBytes":2904,"fullRedrawBytes":3058,"diffRedrawBytes":163,"diffRedrawMs":0.01300000000000523,"noopRedrawBytes":0,"blockFullBytes":3058,"blockDiffBytes":163,"blockNoopBytes":0,"cpuMsPer500":31,"memDeltaKb":1586.1015625,"idleHandleDelta":0,"idleTimerDelta":0,"notifCycleMs":1.6958000000000055,"sessionTrackMs":3.883400000000009,"oauthWrites":5,"mcpLatencyMs":1.2410139999999998,"mcpThroughputRps":805.7926824354923,"idleCpuMs":0,"rssBytes":67678208}
{"side":"B","helpMs":75.84670000000006,"moduleLoadMs":23.0459,"renderPerFrameMs":0.0632512,"frameBytes":2865,"fullRedrawBytes":3019,"diffRedrawBytes":45,"diffRedrawMs":0.43540000000000134,"noopRedrawBytes":0,"blockFullBytes":3019,"blockDiffBytes":45,"blockNoopBytes":0,"cpuMsPer500":32,"memDeltaKb":1049.6875,"idleHandleDelta":0,"idleTimerDelta":0,"notifCycleMs":2.4547000000000025,"sessionTrackMs":5.5371000000000095,"oauthWrites":5,"mcpLatencyMs":1.3191960000000003,"mcpThroughputRps":758.0374713082815,"idleCpuMs":0,"rssBytes":67969024}
```

## Raw worker and help measurements before the width fast path

```jsonl
{"side":"A","helpMs":88.11289999999997,"moduleLoadMs":20.0359,"renderPerFrameMs":0.07337200000000002,"frameBytes":2904,"fullRedrawBytes":3058,"diffRedrawBytes":163,"diffRedrawMs":0.022800000000003706,"noopRedrawBytes":0,"blockFullBytes":3058,"blockDiffBytes":163,"blockNoopBytes":0,"cpuMsPer500":47,"memDeltaKb":1585.40625,"idleHandleDelta":0,"idleTimerDelta":0,"notifCycleMs":1.4780999999999977,"sessionTrackMs":2.9518000000000058,"oauthWrites":5,"mcpLatencyMs":1.150246,"mcpThroughputRps":869.3792458308917,"idleCpuMs":0,"rssBytes":67928064}
{"side":"B","helpMs":69.5761,"moduleLoadMs":21.345899999999997,"renderPerFrameMs":0.3473972,"frameBytes":2865,"fullRedrawBytes":3019,"diffRedrawBytes":45,"diffRedrawMs":0.2755999999999972,"noopRedrawBytes":0,"blockFullBytes":3019,"blockDiffBytes":45,"blockNoopBytes":0,"cpuMsPer500":172,"memDeltaKb":3826.890625,"idleHandleDelta":0,"idleTimerDelta":0,"notifCycleMs":1.4462000000000046,"sessionTrackMs":3.9731999999999914,"oauthWrites":5,"mcpLatencyMs":1.070546,"mcpThroughputRps":934.102784934043,"idleCpuMs":0,"rssBytes":73437184}
{"side":"B","helpMs":71.48900000000003,"moduleLoadMs":20.9189,"renderPerFrameMs":0.3308026,"frameBytes":2865,"fullRedrawBytes":3019,"diffRedrawBytes":45,"diffRedrawMs":0.3201999999999998,"noopRedrawBytes":0,"blockFullBytes":3019,"blockDiffBytes":45,"blockNoopBytes":0,"cpuMsPer500":172,"memDeltaKb":2024.7421875,"idleHandleDelta":0,"idleTimerDelta":0,"notifCycleMs":1.8200999999999965,"sessionTrackMs":3.1240999999999985,"oauthWrites":5,"mcpLatencyMs":1.1698640000000007,"mcpThroughputRps":854.8002160934941,"idleCpuMs":0,"rssBytes":72105984}
{"side":"A","helpMs":83.8771999999999,"moduleLoadMs":19.2364,"renderPerFrameMs":0.06848399999999998,"frameBytes":2904,"fullRedrawBytes":3058,"diffRedrawBytes":163,"diffRedrawMs":0.013199999999997658,"noopRedrawBytes":0,"blockFullBytes":3058,"blockDiffBytes":163,"blockNoopBytes":0,"cpuMsPer500":31,"memDeltaKb":1655.9921875,"idleHandleDelta":0,"idleTimerDelta":0,"notifCycleMs":1.620199999999997,"sessionTrackMs":3.384900000000002,"oauthWrites":5,"mcpLatencyMs":1.185762,"mcpThroughputRps":843.3395571792653,"idleCpuMs":0,"rssBytes":67809280}
{"side":"A","helpMs":83.25070000000005,"moduleLoadMs":19.2881,"renderPerFrameMs":0.0779804,"frameBytes":2904,"fullRedrawBytes":3058,"diffRedrawBytes":163,"diffRedrawMs":0.013299999999986767,"noopRedrawBytes":0,"blockFullBytes":3058,"blockDiffBytes":163,"blockNoopBytes":0,"cpuMsPer500":78,"memDeltaKb":1747.8046875,"idleHandleDelta":0,"idleTimerDelta":0,"notifCycleMs":1.5307999999999993,"sessionTrackMs":3.140100000000004,"oauthWrites":5,"mcpLatencyMs":1.203812,"mcpThroughputRps":830.6944938246171,"idleCpuMs":0,"rssBytes":67932160}
{"side":"B","helpMs":71.37830000000031,"moduleLoadMs":22.6075,"renderPerFrameMs":0.329349,"frameBytes":2865,"fullRedrawBytes":3019,"diffRedrawBytes":45,"diffRedrawMs":0.26839999999998554,"noopRedrawBytes":0,"blockFullBytes":3019,"blockDiffBytes":45,"blockNoopBytes":0,"cpuMsPer500":188,"memDeltaKb":3798.34375,"idleHandleDelta":0,"idleTimerDelta":0,"notifCycleMs":1.5295999999999879,"sessionTrackMs":3.6358999999999924,"oauthWrites":5,"mcpLatencyMs":1.060604,"mcpThroughputRps":942.8589746974365,"idleCpuMs":0,"rssBytes":72642560}
{"side":"B","helpMs":68.90709999999945,"moduleLoadMs":20.9564,"renderPerFrameMs":0.3176784,"frameBytes":2865,"fullRedrawBytes":3019,"diffRedrawBytes":45,"diffRedrawMs":0.2909999999999968,"noopRedrawBytes":0,"blockFullBytes":3019,"blockDiffBytes":45,"blockNoopBytes":0,"cpuMsPer500":188,"memDeltaKb":1829.984375,"idleHandleDelta":0,"idleTimerDelta":0,"notifCycleMs":1.3992000000000075,"sessionTrackMs":3.37469999999999,"oauthWrites":5,"mcpLatencyMs":1.3184160000000003,"mcpThroughputRps":758.485940704603,"idleCpuMs":0,"rssBytes":73203712}
{"side":"A","helpMs":81.21740000000045,"moduleLoadMs":18.6922,"renderPerFrameMs":0.07460139999999998,"frameBytes":2904,"fullRedrawBytes":3058,"diffRedrawBytes":163,"diffRedrawMs":0.013499999999993406,"noopRedrawBytes":0,"blockFullBytes":3058,"blockDiffBytes":163,"blockNoopBytes":0,"cpuMsPer500":31,"memDeltaKb":1498.0234375,"idleHandleDelta":0,"idleTimerDelta":0,"notifCycleMs":1.4989999999999952,"sessionTrackMs":2.9662000000000006,"oauthWrites":5,"mcpLatencyMs":1.1288960000000001,"mcpThroughputRps":885.8211916775326,"idleCpuMs":0,"rssBytes":68239360}
{"side":"A","helpMs":79.61220000000048,"moduleLoadMs":18.441899999999997,"renderPerFrameMs":0.08064219999999998,"frameBytes":2904,"fullRedrawBytes":3058,"diffRedrawBytes":163,"diffRedrawMs":0.013599999999996726,"noopRedrawBytes":0,"blockFullBytes":3058,"blockDiffBytes":163,"blockNoopBytes":0,"cpuMsPer500":31,"memDeltaKb":1622.5546875,"idleHandleDelta":0,"idleTimerDelta":0,"notifCycleMs":1.515900000000002,"sessionTrackMs":2.9732000000000056,"oauthWrites":5,"mcpLatencyMs":1.0517820000000002,"mcpThroughputRps":950.7673643397584,"idleCpuMs":0,"rssBytes":67497984}
{"side":"B","helpMs":78.42929999999978,"moduleLoadMs":24.113699999999998,"renderPerFrameMs":0.33772620000000003,"frameBytes":2865,"fullRedrawBytes":3019,"diffRedrawBytes":45,"diffRedrawMs":0.32780000000002474,"noopRedrawBytes":0,"blockFullBytes":3019,"blockDiffBytes":45,"blockNoopBytes":0,"cpuMsPer500":219,"memDeltaKb":3939.9140625,"idleHandleDelta":0,"idleTimerDelta":0,"notifCycleMs":1.5685000000000002,"sessionTrackMs":3.2690000000000055,"oauthWrites":5,"mcpLatencyMs":1.0762340000000001,"mcpThroughputRps":929.1659620491454,"idleCpuMs":0,"rssBytes":72396800}
```
