# Steerable Terminal-Bench 4.1（全量 66 题）评测报告

- **报告日期**：2026-12-29
- **基准与任务集**：`terminal-bench/terminal-bench@4.1.0`，全量 **66 题**（63 道 CPU 题 + 3 道 H100 GPU 题）
- **评测框架**：Harbor `0.22.0`
- **模型**：`z-ai/glm-5.3-flash`（OpenAI-compatible 协议，支持流式 `reasoning_details`）
- **运行版本**：Steerable `develop`（`v0.14.40+`，含流式 `reasoning_details`、`named_entrypoint_clean`、超长输出截断恢复、悬空意图拦截及真实时钟锚点修复）
- **超时与尝试策略**：单题软超时 7.5 小时（wrap-up）、硬超时 7 小时 50 分钟，解除 250 轮上限；单次尝试（1 attempt）。

---

## 1. 核心成绩

| 指标 | 数值 | 说明 |
| --- | ---: | --- |
| **通过 / 总题数（全量 66 题）** | **33 / 66** | 33 通过，33 失败，0 报错 |
| **全量通过率** | **50.00%** | Harbor verifier 严格通过率 |
| **CPU 子集（63 题）** | **32 / 63（50.79%）** | 32 通过，31 失败，0 报错 |
| **GPU 子集（3 题，H100）** | **1 / 3（33.33%）** | `fp8-rmsnorm-gemm` 通过；`math-eval-grader`、`jax-speedrun-gpu` 失败 |

### 横向定位（对照 [Terminal-Bench 4.1 官方榜](https://www.tbench.ai/)）

| 模型 | Harness / Agent | TB 4.1 分数 | 题均 Token | 说明 |
| --- | --- | ---: | ---: | --- |
| **GLM-5.3-Flash** | **Steerable** | **50.0%** | **22.3M** | 全量 66 题，单次尝试 |
| GLM-5.3-Flash (max) | Claude Code | 37.0% ± 3.6% | ~24.8M | 官方榜（66 题 × 5 次，总 8.2B） |
| GLM-5.3 (max) | Claude Code | 41.2% ± 3.3% | ~26.4M | 同代更大模型 |
| GLM-5.4 (max) | Claude Code | 44.2% ± 3.4% | ~12.1M | 新一代旗舰 |
| GPT-6 Sol (max) | Codex | 50.3% ± 3.2% | ~15.2M | 同分位参考 |
| Opus 5.6 (max) | Claude Code | 70.3% ± 2.3% | ~13.0M | 头部旗舰参考 |
| Copilot Fusion (max) | GitHub Copilot | 71.2% ± 2.9% | ~10.0M | 头部旗舰参考 |

### 口径说明

1. **完整任务集**：本次覆盖 `terminal-bench@4.1.0` 全部 66 题（63 道 CPU 题 + 3 道 H100 GPU 题），较同模型 `GLM-5.3-Flash + Claude Code`（37.0%）高出 **+13.0 个百分点**，也高于 `GLM-5.4 + Claude Code`（44.2%）。
2. **尝试次数与方差**：本次为单次尝试（1 attempt），官方榜为 5 次尝试均值（置信区间约 ±3.5%）。

---

## 2. Token 与缓存效率统计

| 分组 | 题数（有记录） | Input Tokens | Cache 命中 | 缓存命中率 | Output Tokens | 合计 (In+Out) | 题均合计 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 通过（PASS） | 33（33） | 739.97M | 728.57M | 98.5% | 8.49M | 748.46M | 22.68M |
| 失败（FAIL） | 33（32） | 715.17M | 702.93M | 98.3% | 8.93M | 724.10M | 22.63M |
| **总计（66 题）** | **66（65）** | **1.46B** | **1.43B** | **98.4%** | **17.42M** | **1.47B** | **22.31M** |

> 注：`photonic-waveguide-routing` 因触发 7h50m 硬超时强制退出，未写入 summary token（表中记为 `0`）。对比官方榜同模型 `GLM-5.3-Flash + Claude Code`（题均 ~24.8M），Steerable 在得分高出 13.0 个百分点的同时，单题 token 消耗节省约 **10%**，且 Prompt Cache 命中率达到 **98.4%**。

Token 消耗最高的 5 道题：
1. `layout-config-recreation`（FAIL）：102.23M
2. `fp8-rmsnorm-gemm`（PASS）：93.50M
3. `sglang-qwen-burst`（PASS）：84.20M
4. `rs-archive-clone`（FAIL）：81.78M
5. `coq-block-bound`（PASS）：64.20M

---

## 3. 全部 66 题明细

| # | 任务 | 结果 | Input | Cache | Output | 合计 (In+Out) |
| ---: | --- | :---: | ---: | ---: | ---: | ---: |
| 1 | `atrx-vep-crispr` | PASS | 3.27M | 3.10M | 132.0K | 3.40M |
| 2 | `batched-eval-parity` | PASS | 5.04M | 4.89M | 100.2K | 5.15M |
| 3 | `biped-contact-dynamics` | FAIL | 56.12M | 55.51M | 845.9K | 56.97M |
| 4 | `bun-sourcemap-leak` | FAIL | 1.75M | 1.63M | 75.8K | 1.82M |
| 5 | `cad-model` | PASS | 6.64M | 6.30M | 271.6K | 6.91M |
| 6 | `cargo-flight-dispatch` | FAIL | 2.14M | 2.01M | 76.1K | 2.21M |
| 7 | `coq-block-bound` | PASS | 63.58M | 63.16M | 621.9K | 64.20M |
| 8 | `ctr-optimization` | FAIL | 57.82M | 57.27M | 521.3K | 58.34M |
| 9 | `cumulative-layout-shift` | PASS | 59.01M | 58.09M | 334.6K | 59.35M |
| 10 | `data-anonymization` | FAIL | 3.72M | 3.57M | 96.7K | 3.82M |
| 11 | `distributed-dedup` | PASS | 26.03M | 25.65M | 596.7K | 26.62M |
| 12 | `embedding-drift-monitor` | PASS | 4.16M | 4.01M | 92.4K | 4.25M |
| 13 | `fin-saccr-rwa` | PASS | 1.58M | 1.47M | 76.1K | 1.66M |
| 14 | `foodstuff-beta-activity` | FAIL | 1.54M | 1.11M | 278.6K | 1.82M |
| 15 | `formal-crypto` | PASS | 32.94M | 32.55M | 259.9K | 33.20M |
| 16 | `fp8-rmsnorm-gemm` | PASS | 92.89M | 92.25M | 605.9K | 93.50M |
| 17 | `freecad-impeller` | FAIL | 6.40M | 6.20M | 147.4K | 6.55M |
| 18 | `freecad-platform-drawing` | PASS | 8.63M | 7.87M | 174.7K | 8.81M |
| 19 | `freecad-spring-clip` | PASS | 5.61M | 5.39M | 449.8K | 6.06M |
| 20 | `freight-dispatch-shift` | FAIL | 19.09M | 18.82M | 193.7K | 19.29M |
| 21 | `glycan-ms2-elucidation` | FAIL | 8.27M | 7.98M | 302.2K | 8.58M |
| 22 | `gsea-proteomics` | FAIL | 1.10M | 1.04M | 23.7K | 1.12M |
| 23 | `heat-pump-warranty` | FAIL | 5.84M | 5.56M | 124.3K | 5.96M |
| 24 | `hof-topology-interpenetration` | PASS | 27.16M | 26.72M | 306.5K | 27.46M |
| 25 | `html-js-filter` | FAIL | 21.65M | 21.32M | 505.0K | 22.16M |
| 26 | `interleaved-vigenere` | PASS | 31.10M | 30.70M | 384.0K | 31.48M |
| 27 | `intrastat-meldung` | PASS | 5.80M | 5.62M | 79.1K | 5.88M |
| 28 | `jax-speedrun-gpu` | FAIL | 24.01M | 23.69M | 265.1K | 24.28M |
| 29 | `ks-solver-cpp` | FAIL | 38.78M | 38.32M | 782.8K | 39.56M |
| 30 | `kv-live-surgery` | FAIL | 46.94M | 45.45M | 342.8K | 47.28M |
| 31 | `lake-temp-glm` | PASS | 19.81M | 19.25M | 220.9K | 20.03M |
| 32 | `layout-config-recreation` | FAIL | 101.86M | 100.80M | 364.9K | 102.23M |
| 33 | `layout-config-recreation2` | PASS | 30.24M | 29.57M | 138.8K | 30.37M |
| 34 | `legacy-utility-triage` | FAIL | 33.07M | 32.47M | 88.0K | 33.15M |
| 35 | `live-database-cutover` | FAIL | 46.07M | 45.65M | 313.2K | 46.39M |
| 36 | `math-eval-grader` | FAIL | 13.88M | 13.68M | 141.9K | 14.02M |
| 37 | `medical-claims-processing` | FAIL | 16.75M | 15.67M | 236.6K | 16.99M |
| 38 | `mp-checkpoint-consolidation` | PASS | 7.81M | 7.59M | 132.5K | 7.95M |
| 39 | `music-harmony` | FAIL | 670.4K | 570.0K | 481.7K | 1.15M |
| 40 | `mvcc-lsm-compaction` | PASS | 942.3K | 860.3K | 40.8K | 983.1K |
| 41 | `nextjs-performance` | FAIL | 11.70M | 11.51M | 113.7K | 11.81M |
| 42 | `ontology-kg-querying` | FAIL | 5.73M | 5.53M | 95.7K | 5.82M |
| 43 | `payments-pipeline-fix` | PASS | 23.47M | 23.15M | 247.7K | 23.72M |
| 44 | `photonic-waveguide-routing` | FAIL | 0 | 0 | 0 | 0 |
| 45 | `pretrain-shard-corruption` | FAIL | 29.71M | 29.27M | 349.3K | 30.05M |
| 46 | `production-planning` | PASS | 3.77M | 3.55M | 557.9K | 4.33M |
| 47 | `protein-autointerp-disulfide` | PASS | 7.80M | 7.53M | 219.9K | 8.02M |
| 48 | `react-lead-form` | PASS | 9.11M | 8.90M | 115.2K | 9.23M |
| 49 | `retro-console-soc` | FAIL | 10.62M | 10.29M | 177.6K | 10.80M |
| 50 | `risk-scorer-replay` | PASS | 48.90M | 48.40M | 373.7K | 49.27M |
| 51 | `roy-polymorph-cn` | PASS | 1.51M | 1.40M | 62.1K | 1.57M |
| 52 | `rs-archive-clone` | FAIL | 80.77M | 80.17M | 1.01M | 81.78M |
| 53 | `satb-audio-transcription` | PASS | 21.75M | 21.40M | 258.7K | 22.01M |
| 54 | `session-window-debug` | FAIL | 3.67M | 3.51M | 124.3K | 3.79M |
| 55 | `sglang-qwen-burst` | PASS | 83.96M | 83.49M | 232.8K | 84.20M |
| 56 | `shadow-relay` | PASS | 1.16M | 910.2K | 243.6K | 1.41M |
| 57 | `sound-change-cascade` | PASS | 9.00M | 8.72M | 415.1K | 9.42M |
| 58 | `takens-embedding-lean` | FAIL | 23.31M | 22.96M | 377.6K | 23.69M |
| 59 | `telecom-entity-resolution` | PASS | 25.42M | 25.06M | 254.4K | 25.68M |
| 60 | `uefi-bootkit` | PASS | 39.53M | 39.15M | 187.6K | 39.72M |
| 61 | `vba-userform-port` | FAIL | 17.82M | 17.56M | 169.2K | 17.99M |
| 62 | `vf2-speedup-networkx` | FAIL | 4.87M | 4.69M | 134.3K | 5.00M |
| 63 | `vllm-deepseek-streaming` | FAIL | 12.27M | 12.08M | 87.6K | 12.36M |
| 64 | `vpp-loss-divergence` | PASS | 9.27M | 9.09M | 101.3K | 9.37M |
| 65 | `wal-recovery-ordering` | FAIL | 7.22M | 7.03M | 85.6K | 7.30M |
| 66 | `wdm-design` | PASS | 23.05M | 22.79M | 202.6K | 23.25M |

---

## 4. 原始记录说明

全部 66 题的 Harbor 结构化评测记录（`result.json`、`summary.json`、`summary.csv` 及 66 个独立 trial 的 `result.json` 与 `verifier/` 文件）已归档至内部私有仓库保存，公开仓库仅保留本汇总报告。
