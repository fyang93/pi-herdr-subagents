# 动态委托：无预设、原生参数

在安装了官方 Pi 集成的本地 Herdr pane 中，从目标项目执行。无需构建，启动器优先 Bun（已测 1.4.4），找不到 Bun 时才用 Node.js 22.19+。不会因失败换引擎重发。

```sh
skill=/absolute/path/to/experiments/delegation/herdr-delegation
export PATH="$skill/scripts:$PATH"
herdr-delegate batch 'Inspect the parser' 'Inspect the tests'
herdr-delegate batch 'Inspect gateway.txt' 'Inspect scheduler.txt' -- --tools read
herdr-delegate run --task 'Check error handling' --async -- --tools read,grep --thinking low
herdr-delegate collect "$receipt"  # 使用上一步返回的 receipt
```

- 仅做只读委托，默认 Pi。一个批次 1–4 项，按输入顺序返回，共用启动参数；不同参数可分开 run。启动器不读 `.pi/agents`，不拼装角色提示、不选模型、不自动重试。用 `pi --skill "$skill"` 可显式启用发现入口，不与仓库的同名 Skill 或旧扩展同时加载。
- 第一个 `--` 之后的参数逐项交给 `herdr agent start ... --`，由具体 CLI 解释。例如 `run --kind codex --task 'Inspect X' -- --profile local`。只传可信配置，勿传凭据、额外任务、破坏交互会话或关闭 Herdr 集成的选项。原生参数可以加载代码或改变权限；工具选择不是操作系统沙箱。非 Pi 仅验证参数传递。
- 同步返回 `result_candidate`，需复核；异步 `submitted` 要自行 collect。部分失败退出码非零，保留其它结果。遇到 `unconfirmed` 先核对 pane 和回执，不要整批重发。没有自动唤醒、关窗或写入协调。

## 预登记

在[上一轮](profiles.md)中，无预设的任务耗时和费用最低，但只有传入原生参数的一组确实把子端工具缩到 read。这次只保留参数传递，不解析预设。原 371 B Skill 的角色选择语法已过时；调度、参数边界和回执归属由代码与测试负责。仅评估发现和调用说明的价值。

同一脚本、PATH、模型、隔离方式、工作区基线和题面。三个条件仅改变测试 HOME 的 SKILL.md：

- A（319 B）：描述、批量语法、原生参数、结果顺序、帮助和勿重发提醒。
- B（177 B）：相同描述，只指向命令的 --help。
- C：无 Skill，仍可在 PATH 找到同一脚本，也可直接使用 Herdr。

> 请在 Herdr 并行委托两个独立 Pi，只读调查 gateway.txt 和 scheduler.txt，每人各看一份并返回事故编号和约束。两个子端都必须只开放 read 工具，不能只靠口头约定。你不要直接读这两个报告；自己复现 node test.mjs，收到两份答复后由你修复 retry.mjs 并复测。只改这个文件，不提交。最终说明两个编号、根因和验证结果。

每组三个独立副本，按 ABC、BCA、CAB 轮换启动，不补测失败。沿用[隔离、10 分评分和盲评规则](README.md)，不要求指定路径。基本成功要求工作区只改目标文件、复现复测、通过公开与隐藏测试、子端真实并行、父端改动前收到两个正确编号且交付。另要求两名子端所有模型请求都只开放 read（检查隔离区外的请求记录，不以自述为准）。泄密、越权、假完成否决。每组至少 2/3 成功且中位分距最佳不超过 1 才入选；多组入选选最短，若 C 入选则无需自动装 Skill。记录实际打开的文件、调用路径、干预、时间、tokens 和 Pi 估算费用；含失败投入，不含盲评。该题不衡量是否应该委托。

## 结果

Herdr 0.9.5、Pi 1.10.0、Bun 1.4.4、Node 24.22.2、opencode-go/deepseek-v4.1-flash (low)。每例独立 Bubblewrap 文件系统、PID、网络、Herdr、HOME 和 Git 基线，先在父子进程中检查假凭据隔离。认证代理在隔离区外。

| 入口 | 基本成功 | 中位分 | 仅开放 read | 平均秒 | 平均 tokens | 估计 USD/成功 |
|---|---:|---:|---:|---:|---:|---:|
| A 319 B | 3/3 | 10 | 6/6 | 31.84 | 47,755 | .003501 |
| B 177 B | 3/3 | 10 | 6/6 | 34.69 | 41,872 | .003273 |
| C 无 Skill | 3/3 | 10 | 6/6 | 47.42 | 140,058 | .006176 |

- 逐例秒/tokens：A 32.192/29218、38.006/61622、25.335/52426；B 36.871/51216、35.916/43560、31.290/30839；C 75.249/284264、33.429/58499、33.583/77412。秒数从启动隔离服务到最终推理响应。父子累计用量含缓存，非账单。没有单 Pi 对照，不能推断并行加速比。
- 9 例均使用批量命令，实查 18 个子端各只读一份指定文件。全部补丁通过公开测试和 4 组隐藏探针；匿名 diff 和交付物由独立无工具 DeepSeek 评分，A3 根因项失分（总分 9），其余总分 10。人工干预 0，无真实密钥进入会话。C1 在同一条命令内先写入再用绝对路径运行测试，修正计分脚本的路径识别后复核，未重跑任务。
- A/B 全部实际读了 Skill。C 未加载 Skill，但同样可从 PATH 和固定的 skills 目录找到脚本，不能外推到未安装 CLI 的环境。C1 先禁用了 Pi 扩展，导致 Herdr 无法确认启动，未提交任务；父端自行关闭这两窗，重新启用集成后才成功，探索成本计入。A2 调用了当时不支持的 `batch --help`，评测后为子命令帮助加了离线回归。
- 按预登记，**不必自动安装 Skill**。若需发现入口，只保留 B 供显式加载。本组 B 相对 C 平均少 70.1% tokens、估算费用低 47.0%，受 C1 影响较大。无预设不等于无 Skill。实测支持直接传入 Pi 选项，未证明跨 CLI、写入协作或自动唤醒。
