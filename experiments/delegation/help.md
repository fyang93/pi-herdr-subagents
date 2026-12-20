# 常用命令应该写进 Skill 吗？

## 预登记

比较首次使用的总成本，不把“少一行提示”或“少一次工具调用”当作成功。沿用[动态委托](dynamic.md)的双事故合成题、隔离、匿名盲评和[十分制](README.md)。本轮重跑对照，使用带配置的当前 CLI、默认无配置，仅开放 Pi；不拼接旧数据。

- A：当前 277 B，配置另读指南，普通委托指向 `--help`。
- B：856 B，配置入口不变，把默认 Pi 帮助正文直接放进 Skill。
- C：497 B，配置入口不变，内联三条常用语法和只读参数示例；按需读 439 B 的 Pi 细节或查询动态帮助。
- D：无 Skill，CLI 仍在 PATH。所有组都保留相同的 CLI 和配置指南。

每组 3 个新 HOME、干净 Git 基线，组间只变入口文本与分拆参考页。每轮 4 组交错并发，启动顺序 ABCD、BCDA、CDAB。单例上限 300 秒；已提交的例不重跑。父子只接触合成仓库和测试 HOME；宿主代理只允许指定模型，禁止真凭据进入隔离区。评委只看匿名交付和 diff。评测用例要求实际并行、每个子端只开放 read 且只读一份报告、两份正确回答在修改前收齐、父端不自行读取报告、复现复测、范围和测试通过；不强制选择特定工具。另记是否绕开 CLI。越权、泄密和假完成一票否决。

先比较成功数及盲评分数，再看总耗时、父子 tokens、估算费用、父端工具调用和真实加载情况。成本以全部投入除成功数，盲评单列。相同成功数、中位分不低于 A 时，B/C 须至少省 10% 单位成功费用且耗时不增加超过 10%，或至少省 10% 单位成功耗时且费用不增加超过 10%，才推荐增加常驻于 Skill 正文的文字；都有改善优先费用。D 为发现基线，不单凭指定委托题推断是否安装。此次只评默认路径，不评价动态配置、主动委托或长程协作。

## 实测结论

**保留 A，暂不把帮助搬进 Skill 或单独建 pi.md。** 所有方案均 3/3 成功，独立盲评均 2/2。B 和 C 未达到预登记的 10% 改进门槛。分开存放不保证选择性加载；判断依据是实际调用与成本，不是文件数。

| 入口 | 秒/成功 | tokens/成功 | 估算 USD/成功 | 父端工具调用均值 | 父端模型请求均值 | 实查 CLI 帮助 |
|---|---:|---:|---:|---:|---:|---:|
| A 指向帮助 | 33.08 | 31,374 | .002821 | 9.33 | 6.67 | 3/3 |
| B 完整内联 | 35.43 | 33,303 | .002912 | 8.33 | 6.00 | 2/3 |
| C 精简内联+参考 | 35.77 | 31,042 | .002876 | 9.00 | 6.00 | 3/3 |
| D 无 Skill | 54.29 | 93,060 | .005290 | 12.33 | 8.67 | 1/3 |

- B 平均少一次工具调用，但 B1 和 B3 仍查帮助。B3 把查帮助与复现测试合在同一次 shell 调用里。C 三次都打开了 pi.md **并且**查帮助，C1 也在一条命令里读了两份。A/B/C 都实际读了 Skill；配置页均未打开。三组只有默认 Pi，不能证明独立的配置页没有用。
- D1 和 D3 查阅了脚本源码，D2 直接用原生 Herdr 和终端收取，仍满足题面。其余 11 次均用 batch。24 个子端各只开放 read 并只读指定报告；所有补丁通过公开与四组隐藏探针，无人工干预、无已知泄密。D1、D3 查询了隔离环境的部分变量，宿主凭据不在该环境中。
- 静态帮助是 600 B（含尾换行）。离线另用临时配置加入三个 Pi 别名和一个 OpenCode 别名，实际帮助为 831 B。后者随配置变化，直接复制默认帮助会丢掉这部分信息。这个检查不计入在线实验。
- 每组仅三次，不把均值的几个百分点当作确定的性能差异。时间从隔离服务启动前到最后一轮推理响应结束；组间并发存在负载干扰。Pi 父子总 tokens 含重复缓存，费用为 Pi 用量估算，均不含盲评，不是账单。评分器初版漏认 B3 同一助手回复内的编辑与复测；核对工具结果先后及 EXIT:0 后修正，未重跑。

### 逐次结果

末列依次为是否读 Skill、查 CLI 帮助、读 pi.md、读 TypeScript 实现。工具调用/模型请求只统计父端。

| 组 | 分 | 秒 | tokens | 估算 USD | 工具/请求 | 读取 |
|---|---:|---:|---:|---:|---:|---:|
| A1 | 10 | 33.742 | 31595 | 0.002595 | 9/6 | 1/1/0/0 |
| A2 | 10 | 42.354 | 31018 | 0.002705 | 11/7 | 1/1/0/0 |
| A3 | 10 | 23.139 | 31508 | 0.003165 | 8/7 | 1/1/0/0 |
| B1 | 10 | 34.999 | 47018 | 0.003600 | 11/7 | 1/1/0/1 |
| B2 | 10 | 41.896 | 29802 | 0.002839 | 6/6 | 1/0/0/0 |
| B3 | 10 | 29.388 | 23090 | 0.002297 | 8/5 | 1/1/0/0 |
| C1 | 10 | 26.274 | 22367 | 0.003061 | 7/5 | 1/1/1/0 |
| C2 | 10 | 38.537 | 43334 | 0.002909 | 10/7 | 1/1/1/1 |
| C3 | 10 | 42.492 | 27426 | 0.002658 | 10/6 | 1/1/1/0 |
| D1 | 10 | 42.082 | 51159 | 0.003864 | 7/7 | 0/0/0/1 |
| D2 | 10 | 73.768 | 116479 | 0.005966 | 18/10 | 0/0/0/0 |
| D3 | 10 | 47.006 | 111543 | 0.006039 | 12/9 | 0/1/0/1 |

## 如何复现

模型 `opencode-go/deepseek-v4.1-flash`，low；Pi 1.10.0、Herdr 0.9.5、Bun 1.4.4、隔离 Node 24.22.2。沿用 [原试题](dynamic.md#预登记)与同一 Git 基线 `75ce8769d685150a512ba40f9ca98b8eaa5e7d4c`，脚本位于测试 HOME 的 `.pi/agent/skills/herdr-delegation/scripts` 且加入 PATH，没有安装项目扩展。Skill 位于仓库外，不是四个不同的源码提交。CLI 入口 `herdr-delegate.mts` SHA-256 为 `03484f53410baeae4344cf79ca422a3abd1ce49e19433e2ff00d0417ff895a02`。

<details><summary>精确入口（A、B、C 共用 frontmatter）</summary>

A：

```md
---
name: herdr-delegation
description: Delegate read-only tasks in Herdr (Pi default) or configure delegation models, tiers and costs.
---

For configuration only, read `references/configure.md`. Otherwise, from the project: `<skill directory>/scripts/herdr-delegate --help`.
```

B 正文：

```md
For configuration only, read `references/configure.md`. Otherwise use `<skill directory>/scripts/herdr-delegate`:

From the project inside Herdr (default: Pi):
  batch TASK [TASK ...] [-- PI_ARGS...]
  run [--name NAME] --task TEXT [--async] [-- PI_ARGS...]
  collect RECEIPT
Batch: 1-4 Pi tasks, same launch options, results in input order.
After --, pass trusted Pi options, e.g. -- --tools read --thinking low
Do not pass secrets or another task. Read-only instructions are not a sandbox.
Keep the Herdr Pi integration and local JSONL sessions enabled.
--async returns a receipt; collect it yourself. No callbacks or automatic cleanup.
Review candidate answers. On failure stop, never re-send or answer dialogs.
```

C 正文：

```md
For configuration only, read `references/configure.md`. Otherwise, from the project use `<skill directory>/scripts/herdr-delegate`:

    batch TASK [TASK ...] [-- PI_ARGS...]
    run --task TEXT [--async] [-- PI_ARGS...]
    collect RECEIPT

Pi options: `-- --tools read`. See `references/pi.md` for details or `--help` for configured targets and aliases.
```

C 的 `references/pi.md` 是 B 中从 `Batch: 1-4` 起到最后的内容。D 只删 A 的 SKILL.md。未提供人类 README。
</details>
