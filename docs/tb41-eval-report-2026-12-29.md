# Steerable Terminal-Bench 4.1（CPU 63 题）评测报告

- **报告日期**：2026-12-29
- **基准与任务集**：`terminal-bench/terminal-bench@4.1.0`，`cpu` 子集（全集 66 题去掉 3 道 GPU 题，共 **63 题**）
- **评测框架**：Harbor `0.22.0`
- **模型**：`z-ai/glm-5.3-flash`（OpenAI-compatible 协议，支持流式 `reasoning_details`）
- **运行版本**：
  - 基线首跑：Steerable `v0.14.40` + 流式 `reasoning_details` 修复（`e67d7fb6`）
  - 6 题定向复测：在上述基线上应用 `develop` `6ea938f7` 的 5 个 Python sidecar 修复文件（`delivery.py`、`headless.py`、`compaction.py`、`tokens.py`、`llm/__init__.py`）
- **超时与重试策略**：单题软超时 7.5 小时（wrap-up）、硬超时 7 小时 50 分钟，解除 250 轮上限；基线为单次尝试（1 attempt），针对 6 道明确命中运行时缺陷的失败题做了 1 轮定向复测并替换合并为统一版本。

---

## 1. 核心成绩

| 口径 | 通过 / 总数 | 通过率 | 报错数 | 备注 |
| --- | ---: | ---: | ---: | --- |
| **纯首跑基线（CPU 63 题）** | 29 / 63 | **46.03%** | 0 | 无挑选重跑，4 个批次完整覆盖 63 题 |
| **统一版本（含 6 题复测替换，CPU 63 题）** | **32 / 63** | **50.79%** | **0** | 6 道修复复测题中 3 道转 PASS（+4.76 pp） |
| 按全集 66 题保守折算（假设 3 道 GPU 题全挂） | 29 / 66 ~ 32 / 66 | **43.94% ~ 48.48%** | 0 | 用于对齐官方 66 题分母 |

### 横向定位（对照 [Terminal-Bench 4.1 官方榜](https://www.tbench.ai/)）

| 模型 | Harness / Agent | TB 4.1 分数 | 题均 Token | 说明 |
| --- | --- | ---: | ---: | --- |
| **GLM-5.3-Flash** | **Steerable（纯首跑基线）** | **46.0%**（66 题折算 43.9%） | **19.5M** | 63 题 CPU，单次尝试 |
| **GLM-5.3-Flash** | **Steerable（统一版）** | **50.8%**（66 题折算 48.5%） | **21.3M** | 63 题 CPU，含 6 题复测替换 |
| GLM-5.3-Flash (max) | Claude Code | 37.0% ± 3.6% | ~24.8M | 官方榜 #34（66 题 × 5 次，总 8.2B） |
| GLM-5.3 (max) | Claude Code | 41.2% ± 3.3% | ~26.4M | 官方榜 #28（同代更大模型） |
| GLM-5.4 (max) | Claude Code | 44.2% ± 3.4% | ~12.1M | 官方榜 #27（新一代旗舰） |
| GPT-6 Sol (max) | Codex | 50.3% ± 3.2% | ~15.2M | 官方榜 #22 |
| Opus 5.6 (max) | Claude Code | 70.3% ± 2.3% | ~13.0M | 官方榜 #2（头部旗舰参考） |
| Copilot Fusion (max) | GitHub Copilot | 71.2% ± 2.9% | ~10.0M | 官方榜 #1（头部旗舰参考） |

### 客观口径说明

1. **任务集差异**：本次运行 63 题 CPU 子集，未包含 3 道 GPU 题；按 66 题分母保守折算，纯首跑仍领先同模型 Claude Code 约 **+6.9 pp**。
2. **复测合并偏差**：统一版本将 6 道失败题替换为复测结果，而未重跑原已通过的 29 题；虽转正的 3 题均对应明确的工程缺陷修复，但正式打榜仍应基于新版本从头执行完整 66 题 × 多次尝试取均值（`avg@5`）。
3. **单次随机方差**：官方榜 5 次运行置信区间约 ±3.5%，单次全集同样存在约 ±3–4% 的随机波动。

---

## 2. Token 与缓存效率统计（统一版 63 题）

| 分组 | 题数（有记录） | Input Tokens | Cache 命中 | 缓存命中率 | Output Tokens | 合计 (In+Out) | 题均合计 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 通过（PASS） | 32（32） | 647.08M | 636.32M | 98.3% | 7.89M | 654.96M | 20.47M |
| 失败（FAIL） | 31（30） | 677.28M | 665.56M | 98.3% | 8.52M | 685.80M | 22.86M |
| **总计（63 题）** | **63（62）** | **1.32B** | **1.30B** | **98.3%** | **16.41M** | **1.34B** | **21.28M** |

> 注：`photonic-waveguide-routing` 在复测中因达到 7h50m 硬超时强制退出，未写入 summary token（在表中记为 `0`）。按纯首跑 63 题基线口径，总消耗为 **1.23B**（题均 **19.5M**），相比官方榜同模型 `GLM-5.3-Flash + Claude Code`（题均 ~24.8M）在得分更高的同时节省约 **21%** 的 token 消耗。

Token 消耗最高的 5 道题：
1. `layout-config-recreation`（FAIL）：102.23M
2. `sglang-qwen-burst`（PASS）：84.20M
3. `rs-archive-clone`（FAIL）：81.78M
4. `coq-block-bound`（PASS，复测转正）：64.20M
5. `cumulative-layout-shift`（PASS）：59.35M

---

## 3. 6 题定向复测变化明细

复测批次 `steerable-retest-fix6` 针对基线中暴露的 3 类运行时问题（命名入口清理、超长输出 `length` 截断续写恢复、无工具调用的悬空意图拦截）进行了验证：

| 任务 | 基线结果 | 复测结果 | 复测 Token | 行为变化说明 |
| --- | :---: | :---: | ---: | --- |
| `freecad-platform-drawing` | FAIL | **PASS** | 8.81M | 74 轮 / 82 次工具调用，验证 `named_entrypoint_clean` 修复生效 |
| `sound-change-cascade` | FAIL | **PASS** | 9.42M | 46 轮 / 49 次工具调用，触发 `length_truncated_recoveries=3` 并成功完成 |
| `coq-block-bound` | FAIL | **PASS** | 64.20M | 195 轮 / 197 次工具调用，触发 `length_truncated_recoveries=4` 并成功完成 |
| `biped-contact-dynamics` | FAIL | FAIL | 56.97M | 152 轮 / 155 次工具调用（`length_truncated_recoveries=3`），成功跳出原先 7.84h 死循环并正常收尾 |
| `retro-console-soc` | FAIL | FAIL | 10.80M | 84 轮 / 88 次工具调用，不再在第 19 轮空退，完整推进到最终验收阶段 |
| `photonic-waveguide-routing` | FAIL | FAIL | N/A | 仍陷入长思考几何手算，在 7h50m 硬超时强制退出 |

---

## 4. 全部 63 题统一明细

| # | 任务 | 结果 | 复测替换 | Input | Cache | Output | 合计 (In+Out) |
| ---: | --- | :---: | :---: | ---: | ---: | ---: | ---: |
| 1 | `atrx-vep-crispr` | PASS | - | 3.27M | 3.10M | 132.0K | 3.40M |
| 2 | `batched-eval-parity` | PASS | - | 5.04M | 4.89M | 100.3K | 5.15M |
| 3 | `biped-contact-dynamics` | FAIL | 是 | 56.12M | 55.51M | 845.9K | 56.97M |
| 4 | `bun-sourcemap-leak` | FAIL | - | 1.75M | 1.63M | 75.8K | 1.82M |
| 5 | `cad-model` | PASS | - | 6.64M | 6.30M | 271.6K | 6.91M |
| 6 | `cargo-flight-dispatch` | FAIL | - | 2.14M | 2.01M | 76.1K | 2.21M |
| 7 | `coq-block-bound` | PASS | 是 | 63.58M | 63.16M | 621.9K | 64.20M |
| 8 | `ctr-optimization` | FAIL | - | 57.82M | 57.27M | 521.3K | 58.34M |
| 9 | `cumulative-layout-shift` | PASS | - | 59.01M | 58.09M | 334.6K | 59.35M |
| 10 | `data-anonymization` | FAIL | - | 3.72M | 3.57M | 96.7K | 3.82M |
| 11 | `distributed-dedup` | PASS | - | 26.03M | 25.65M | 596.7K | 26.62M |
| 12 | `embedding-drift-monitor` | PASS | - | 4.16M | 4.01M | 92.4K | 4.25M |
| 13 | `fin-saccr-rwa` | PASS | - | 1.58M | 1.47M | 76.1K | 1.66M |
| 14 | `foodstuff-beta-activity` | FAIL | - | 1.54M | 1.11M | 278.6K | 1.82M |
| 15 | `formal-crypto` | PASS | - | 32.94M | 32.55M | 259.9K | 33.20M |
| 16 | `freecad-impeller` | FAIL | - | 6.40M | 6.20M | 147.4K | 6.55M |
| 17 | `freecad-platform-drawing` | PASS | 是 | 8.63M | 7.87M | 174.7K | 8.81M |
| 18 | `freecad-spring-clip` | PASS | - | 5.61M | 5.39M | 449.8K | 6.06M |
| 19 | `freight-dispatch-shift` | FAIL | - | 19.09M | 18.82M | 193.7K | 19.29M |
| 20 | `glycan-ms2-elucidation` | FAIL | - | 8.27M | 7.98M | 302.2K | 8.58M |
| 21 | `gsea-proteomics` | FAIL | - | 1.10M | 1.04M | 23.7K | 1.12M |
| 22 | `heat-pump-warranty` | FAIL | - | 5.84M | 5.56M | 124.3K | 5.96M |
| 23 | `hof-topology-interpenetration` | PASS | - | 27.16M | 26.72M | 306.5K | 27.46M |
| 24 | `html-js-filter` | FAIL | - | 21.65M | 21.32M | 505.0K | 22.16M |
| 25 | `interleaved-vigenere` | PASS | - | 31.10M | 30.70M | 384.0K | 31.48M |
| 26 | `intrastat-meldung` | PASS | - | 5.80M | 5.62M | 79.1K | 5.88M |
| 27 | `ks-solver-cpp` | FAIL | - | 38.78M | 38.32M | 782.8K | 39.56M |
| 28 | `kv-live-surgery` | FAIL | - | 46.94M | 45.45M | 342.8K | 47.28M |
| 29 | `lake-temp-glm` | PASS | - | 19.81M | 19.25M | 220.9K | 20.03M |
| 30 | `layout-config-recreation` | FAIL | - | 101.86M | 100.80M | 364.9K | 102.23M |
| 31 | `layout-config-recreation2` | PASS | - | 30.24M | 29.57M | 138.8K | 30.37M |
| 32 | `legacy-utility-triage` | FAIL | - | 33.07M | 32.47M | 88.0K | 33.15M |
| 33 | `live-database-cutover` | FAIL | - | 46.07M | 45.65M | 313.2K | 46.39M |
| 34 | `medical-claims-processing` | FAIL | - | 16.75M | 15.67M | 236.6K | 16.99M |
| 35 | `mp-checkpoint-consolidation` | PASS | - | 7.81M | 7.59M | 132.5K | 7.95M |
| 36 | `music-harmony` | FAIL | - | 670.4K | 570.0K | 481.7K | 1.15M |
| 37 | `mvcc-lsm-compaction` | PASS | - | 942.3K | 860.3K | 40.8K | 983.1K |
| 38 | `nextjs-performance` | FAIL | - | 11.70M | 11.51M | 113.7K | 11.81M |
| 39 | `ontology-kg-querying` | FAIL | - | 5.73M | 5.53M | 95.7K | 5.82M |
| 40 | `payments-pipeline-fix` | PASS | - | 23.47M | 23.15M | 247.7K | 23.72M |
| 41 | `photonic-waveguide-routing` | FAIL | 是 | 0 | 0 | 0 | 0 |
| 42 | `pretrain-shard-corruption` | FAIL | - | 29.71M | 29.27M | 349.3K | 30.05M |
| 43 | `production-planning` | PASS | - | 3.77M | 3.55M | 557.9K | 4.33M |
| 44 | `protein-autointerp-disulfide` | PASS | - | 7.80M | 7.53M | 219.9K | 8.02M |
| 45 | `react-lead-form` | PASS | - | 9.11M | 8.90M | 115.2K | 9.23M |
| 46 | `retro-console-soc` | FAIL | 是 | 10.62M | 10.29M | 177.6K | 10.80M |
| 47 | `risk-scorer-replay` | PASS | - | 48.90M | 48.40M | 373.7K | 49.27M |
| 48 | `roy-polymorph-cn` | PASS | - | 1.51M | 1.40M | 62.1K | 1.57M |
| 49 | `rs-archive-clone` | FAIL | - | 80.77M | 80.17M | 1.01M | 81.78M |
| 50 | `satb-audio-transcription` | PASS | - | 21.75M | 21.40M | 258.7K | 22.01M |
| 51 | `session-window-debug` | FAIL | - | 3.67M | 3.51M | 124.3K | 3.79M |
| 52 | `sglang-qwen-burst` | PASS | - | 83.96M | 83.49M | 232.8K | 84.20M |
| 53 | `shadow-relay` | PASS | - | 1.16M | 910.2K | 243.6K | 1.41M |
| 54 | `sound-change-cascade` | PASS | 是 | 9.00M | 8.72M | 415.1K | 9.42M |
| 55 | `takens-embedding-lean` | FAIL | - | 23.31M | 22.96M | 377.6K | 23.69M |
| 56 | `telecom-entity-resolution` | PASS | - | 25.42M | 25.06M | 254.4K | 25.68M |
| 57 | `uefi-bootkit` | PASS | - | 39.53M | 39.15M | 187.6K | 39.72M |
| 58 | `vba-userform-port` | FAIL | - | 17.82M | 17.56M | 169.2K | 17.99M |
| 59 | `vf2-speedup-networkx` | FAIL | - | 4.87M | 4.69M | 134.3K | 5.00M |
| 60 | `vllm-deepseek-streaming` | FAIL | - | 12.27M | 12.08M | 87.6K | 12.36M |
| 61 | `vpp-loss-divergence` | PASS | - | 9.27M | 9.09M | 101.3K | 9.37M |
| 62 | `wal-recovery-ordering` | FAIL | - | 7.22M | 7.03M | 85.6K | 7.30M |
| 63 | `wdm-design` | PASS | - | 23.05M | 22.79M | 202.6K | 23.25M |

---

## 5. 原始归档位置

本地统一归档目录（gitignored）：`evals/jobs/steerable-tb41-cpu-unified/2026-12-29__unified/`，包含：
- `result.json`：Harbor 格式统一汇总
- `summary.json` / `summary.csv`：63 题结构化明细
- `<task>__<id>/result.json` 与 `verifier/reward*`：全部 63 个独立 trial 的评测结果
