# Dot2API

**把你的 ChatGPT Dot 变成兼容 OpenAI 的 API。** 代码发出请求，Dot 处理任务，答案直接返回给调用方。

[交互演示](https://chutianwong.github.io/Dot2API/) · [English](README.md) · [接入指南](docs/setup.md) · [接口](docs/api.md) · [安全说明](SECURITY.md)

[![Dot2API 任务流程](docs/preview.png)](https://chutianwong.github.io/Dot2API/)

Dot2API 是一个自托管网关，使用 OpenAI 支持的 [MCP Events](https://developers.openai.com/plugins/build/mcp-events)。有任务时，通知里只带任务编号。个人 Dot 通过 MCP 领取正文、提交答案，调用方收到 Chat Completions 或 Responses 格式的结果。

网关不需要 OpenAI 密码、Cookie、订阅令牌或 OpenAI API Key。真实使用需要有权限的 Dot 账号、可用的自定义 MCP 连接器和公网 HTTPS 服务。用量按实际产品规则计算。这是独立开源项目。

## 先试一遍

使用 Node.js 22.13 或更新版本，无需安装运行时依赖。

```sh
git clone https://github.com/ChutianWong/Dot2API.git
cd Dot2API
node bin/dot2api.mjs demo
```

演示在本机启动临时服务，验证签名回调，模拟 Dot 领取任务、回传答案，再验证成员不能进入个人队列。全程使用样例文本，结束后退出。

## 两种用法

| 身份 | 模型名 | 能做什么 |
| --- | --- | --- |
| 所有者 | `dot` | 给个人 Dot 派任务，查询、取消任务。队列在本地短期保存加密的任务正文，依次处理。 |
| 成员 | `text` | 只向单独配置的本机推理服务发送一次文本。服务离线返回 503，绝不会改派到个人 Dot。 |

**个人 Dot 可能拥有自己的记忆、邮箱、浏览器登录和电脑权限。所有者密钥只留给自己。** 成员使用各自的文本密钥，无法访问个人队列和 MCP。成员没有共享你的 Dot 算力。若希望每个人都用 Dot，请各自部署并连接自己的账号。

## 接入自己的 Dot

1. 运行 `node bin/dot2api.mjs init`。默认状态目录为用户主目录下的 `.config/dot2api`。妥善保管，勿提交到 Git。
2. 准备独立的 HTTPS 域名，按[接入步骤](docs/setup.md)只公开 OAuth 发现、授权和 MCP 路径。请把 `/v1` 留在私有网络。
3. 配置 `DOT2API_PUBLIC_URL` 和 ChatGPT 显示的精确回调地址 `DOT2API_REDIRECT_URIS`，设置核实过的通知主机名 `DOT2API_CALLBACK_HOSTS`，运行 `node bin/dot2api.mjs serve`。
4. 在 ChatGPT 添加自定义 MCP 服务，用 OAuth 连接。仅在自己的 HTTPS 域名输入由 `node bin/dot2api.mjs key pair` 显示的本地配对码。选择订阅 `job.ready`，按[说明](docs/setup.md#subscribe)让 Dot 领取任务并回传答案。
5. 用 `node bin/dot2api.mjs doctor` 检查订阅，随后用 `node bin/dot2api.mjs ask "给小花园起三个名字"` 发送一条无隐私测试。

如只使用成员模式，可跳过 Dot 配对。参见[本地模型设置](docs/setup.md#local-text-for-members)。配置后，用 `node bin/dot2api.mjs member add sam` 为一位成员生成专用密钥。

## 客户端示例

在本机安全保存 `node bin/dot2api.mjs key owner` 的输出，将其置于 `DOT2API_OWNER_KEY` 环境变量中。安装 Python 的 `openai` 客户端后运行下面的示例。

```python
import os
import httpx2
from openai import OpenAI

client = OpenAI(
    api_key=os.environ["DOT2API_OWNER_KEY"],
    base_url="http://127.0.0.1:8787/v1",
    timeout=620,
    max_retries=0,
    http_client=httpx2.Client(trust_env=False),
)
result = client.responses.create(model="dot", input="给小花园起三个名字", store=False)
print(result.output_text)
```

## 适用范围

- 仅支持单条用户文本。可返回 JSON 或 SSE。SSE 先保活，答案完成后整段返回，不提供逐 token 生成。
- 不接受自带工具、附件、系统提示、历史会话引用或任意模型参数。长任务可用[异步队列](docs/api.md#asynchronous-jobs)。
- `store=false` 不会清除 Dot 本身的记忆。成员请求不写入任务库，仍应核查本地模型服务的日志设置。
- 当前为实验版，实测了模拟工作端和真实 SDK。个人 Dot 的授权、回调、实际用量需要在部署环境中验证。项目不承诺免扣额度。

[验证方法](docs/verification.md) · [许可证](LICENSE) · [致谢](docs/credits.md)
