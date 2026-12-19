> 简体中文版 · 2026-12-12 · 如有出入，请以[英文原文](README.md)和[许可协议](LICENSE)为准。

<div align="center">
  <a href="https://trycloudmail.com">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg">
      <img src="docs/images/logo.svg" alt="cloudmail" height="72">
    </picture>
  </a>
  <p><a href="README.md">English</a></p>
  <h1>One inbox for all your domains on Cloudflare</h1>
  <p><strong>在 Cloudflare 上用一个收件箱管理你的所有域名</strong></p>
  <p>在同一个地方阅读多个项目的邮件。点击“回复”时，发件地址会自动与收到这封邮件的邮箱一致。<br>
    为团队成员分配各自的登录账号，为智能体分配各自的邮箱，发送前须经人工批准。</p>
  <p><a href="https://deploy.workers.cloudflare.com/?url=https://github.com/cloudmail-hq/cloudmail"><img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare" height="40"></a></p>
  <p>无需绑定银行卡即可试用 7 天。之后每个部署一次性付费：单个域名 $9，不限域名 $29。<br>
    不按用户收费。请为 Cloudflare Workers Paid 预留每月约 $5 的预算，额外用量另计。</p>
  <p>
    <a href="https://demo.trycloudmail.com">在线演示</a> ·
    <a href="https://trycloudmail.com/features">功能</a> ·
    <a href="https://trycloudmail.com/pricing">定价</a> ·
    <a href="https://trycloudmail.com/agents">面向 AI 智能体</a> ·
    <a href="https://trycloudmail.com/deploy">部署</a> ·
    <a href="https://trycloudmail.com/docs">API 文档</a> ·
    <a href="https://trycloudmail.com/compare">对比</a> ·
    <a href="https://youtu.be/X7BcVZdHAk8">视频</a>
  </p>
</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/inbox-demo-dark.svg">
    <img src="docs/images/inbox-demo.svg" alt="cloudmail 收件箱：一封新邮件到达，AI 为其生成摘要并起草回复，再由人工批准发送" width="100%">
  </picture>
</p>

cloudmail 是一款完整的网页邮箱应用，部署在你自己的 Cloudflare
账户中。发往你域名的邮件通过 Cloudflare Email Routing 接收，每个
邮箱都存放在各自独立的私有数据库中，附件则保存在你的 R2 存储桶里。
邮件不会经过我们的服务器。应用唯一会发送给我们的内容是
许可证签到（licence check-in）。

**每个新部署均可免费运行 7 天**，期间所有功能全部开启，
且无需绑定银行卡。试用期结束后需要购买许可证，一次性付费。


<div align="center">
  <a href="https://youtu.be/X7BcVZdHAk8">
    <img src="docs/images/video-poster.webp" alt="观看 cloudmail 视频：在你自己的 Cloudflare 账户中运行企业邮箱" width="720">
  </a>
</div>

## Why teams choose cloudmail

为什么团队选择 cloudmail

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>邮件归你所有</strong><br>
      每个邮箱、附件和搜索索引都存放在你的 Cloudflare 账户中。我们永远看不到你的邮件。
    </td>
    <td width="50%" valign="top">
      <strong>一次性付费</strong><br>
      $9 或 $29，只需支付一次。我们不按席位收费。Cloudflare 仍按用量计费。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>内置 AI</strong><br>
      摘要、邮件分拣、回复草稿和“Ask your inbox”（向收件箱提问）运行在你账户中的 Workers AI 上，也可以运行在你自己的 AI 网关上。
    </td>
    <td width="50%" valign="top">
      <strong>专为 AI 智能体打造</strong><br>
      每个智能体都有自己的邮箱。智能体通过 MCP 服务器、CLI、SDK 或 REST API 工作，默认情况下，它们发送的邮件须等待人工批准。
    </td>
  </tr>
</table>

**它不是什么**

- **不是办公套件。** 它提供电子邮件，网页应用中还带有日历和联系人，二者也可以通过 CalDAV 和 CardDAV 同步到 Apple、Thunderbird 和 Android 应用，会议邀请可与 Gmail 和 Outlook 互通。它不提供文档、网盘或视频通话，也不支持成员之间共享日历或查看空闲/忙碌状态。
- **不为邮件客户端提供 SMTP，IMAP 是附加组件。** iPhone、iPad 和 Android 的邮件应用通过 Exchange ActiveSync 并使用应用专用密码连接，可同步邮件、日历和联系人。运行可选的 [IMAP bridge（IMAP 桥接）](docs/imap.md)后，Mac 上的 Apple Mail、Outlook 和 Thunderbird 可以通过 IMAP 阅读和归档邮件，但目前还不能通过 cloudmail 发送邮件。Apple 日历和通讯录以及 Thunderbird 可以通过 CalDAV 和 CardDAV 同步日历和联系人，新版 Outlook 则不行。网页应用也可以安装到手机上，并支持推送通知。
- **不是托管服务。** 它运行在你的 Cloudflare 账户中，因此你需要有一个 Cloudflare 账户。

## Screenshots

截图

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/images/shot-conversation.webp" alt="cloudmail 中的一个会话，邮件线程上方显示 AI 摘要" width="100%">
      <br><strong>带 AI 摘要的会话</strong>
      <br>邮件线程、标签和附件，摘要显示在顶部。
    </td>
    <td width="50%" valign="top">
      <img src="docs/images/shot-assistant.webp" alt="cloudmail AI 邮件助手正在回答关于收件箱的问题并起草回复" width="100%">
      <br><strong>能起草回复的助手</strong>
      <br>问它哪些邮件需要处理。它起草，你发送。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/images/shot-approvals.webp" alt="批准一封 AI 智能体请求发送的邮件" width="100%">
      <br><strong>智能体发送的邮件须等待批准</strong>
      <br>准确查看智能体想要发送的内容，然后批准、编辑或拒绝。
    </td>
    <td width="50%" valign="top">
      <img src="docs/images/shot-search.webp" alt="在 cloudmail 中同时搜索所有邮箱" width="100%">
      <br><strong>跨所有邮箱搜索</strong>
      <br>支持关键词搜索和语义搜索，可使用 <code>from:</code> 和 <code>has:</code> 等运算符。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/images/shot-compose.webp" alt="在 cloudmail 编辑器中撰写邮件" width="100%">
      <br><strong>功能完整的编辑器</strong>
      <br>支持富文本、附件、签名、模板，以及可撤销的定时发送。
    </td>
    <td width="50%" valign="top">
      <img src="docs/images/shot-sequences.webp" alt="一个包含多个步骤和已加入联系人的邮件序列" width="100%">
      <br><strong>邮件序列</strong>
      <br>多步骤跟进邮件，可查看加入情况和进度。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/images/shot-domains.webp" alt="cloudmail 设置中的自定义邮件域名和发送健康状况" width="100%">
      <br><strong>所有域名集中管理</strong>
      <br>添加域名、检查其 DNS 记录并监控发送健康状况。
    </td>
    <td width="50%" valign="top">
      <img src="docs/images/shot-analytics.webp" alt="cloudmail 中的邮件分析：打开、点击和送达" width="100%">
      <br><strong>数据分析</strong>
      <br>送达、打开、点击、DMARC 报告和用量。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/images/shot-dark.webp" alt="深色模式下的 cloudmail 收件箱" width="100%">
      <br><strong>深色模式</strong>
      <br>跟随系统设置，也可以手动切换。
    </td>
    <td width="50%" valign="top">
      <img src="docs/images/shot-phone.webp" alt="手机上的 cloudmail：收件箱和一个会话" width="100%">
      <br><strong>在手机上使用</strong>
      <br>可作为应用安装，并支持推送通知。
    </td>
  </tr>
</table>

## Features

功能特性

- **[网页邮箱（Webmail）](https://trycloudmail.com/features/webmail)。** 支持会话线程、文件夹和标签、稍后提醒（snooze）、定时发送（30 秒内可撤销）、搜索运算符（`from:`、`has:`、`before:` …）和批量操作。编辑器功能丰富，支持附件、内嵌图片、签名和模板。
- **[使用你自己的域名收发邮件](https://trycloudmail.com/features/custom-domain-email)。** 可添加的域名数量以许可证（licence）允许的上限为准，邮箱、别名和全收（catch-all）地址不限数量。系统会实时检查 SPF、DKIM 和 DMARC。引导式设置会在修改前列出每一项 DNS 变更，并且可以撤销。
- **[共享收件箱](https://trycloudmail.com/features/shared-inbox)。** 支持邀请成员，提供所有者、管理员和按邮箱分配的角色，并支持委派和访问日志。
- **[AI 邮件助手](https://trycloudmail.com/features/ai-email-assistant)。** 提供摘要、每日简报、带标签和 Screener（筛选器）的 [AI 分拣](https://trycloudmail.com/features/ai-email-triage)、语义搜索、[Ask your inbox（向收件箱提问）](https://trycloudmail.com/features/ask-your-inbox)，以及可以起草回复的助手。它运行在你账户中的 Workers AI 上，也可以运行在[你自己的 Anthropic 或 OpenAI 兼容网关](https://trycloudmail.com/features/bring-your-own-ai)上。
- **规则与回复。** 支持过滤规则、静音会话和跟进提醒。休假自动回复不会回复邮件列表，也不会与其他自动回复程序形成循环。
- **[邮件序列](https://trycloudmail.com/features/email-sequences)。** 多步骤跟进邮件，对方一回复就自动停止。
- **[发信与送达率](https://trycloudmail.com/features/email-deliverability)。** 默认使用 Cloudflare Email Service，也可以按域名改用 Amazon SES 或 Resend。支持抑制列表（suppressions）、退订邮件头、垃圾邮件率熔断机制，以及可选的打开和点击追踪。
- **[安全](https://trycloudmail.com/features/email-security)。** 支持密码（scrypt）、通行密钥（passkeys）、TOTP 双重验证、恢复码、Turnstile 和速率限制。邮件在沙箱中渲染，远程图片默认屏蔽，直到你允许加载。
- **[隐私](https://trycloudmail.com/features/email-privacy)。** 可以将全部数据导出为 `.mbox`，可以删除账户，支持保留规则，也可以选择退出追踪。
- **[导入](https://trycloudmail.com/features/email-import)。** 支持导入 Google Takeout 的 `.mbox` 文件和 `.eml` 归档，也可以通过 IMAP 从原邮件服务商导入。
- **[手机](https://trycloudmail.com/features/mobile-email-app)。** 提供可安装的 Web 应用，支持 Web Push 通知。

每项设置的说明见 **[docs/reference.md](docs/reference.md)**。

## Email for AI agents

面向 AI 智能体的邮件

<p align="center">
  <img src="docs/images/agent-demo.svg" alt="AI 智能体通过 cloudmail CLI 和 MCP 服务器发送邮件；这封邮件会被暂扣，直到有人批准" width="640">
</p>

你可以为每个智能体分配[独立的邮箱](https://trycloudmail.com/features/agent-inboxes)，每个邮箱有自己的令牌、发信规则和过期时间。智能体可以通过以下四种方式接入 cloudmail：

- **[MCP 服务器](https://trycloudmail.com/features/email-mcp-server)。** 在 `https://<your-host>/mcp` 提供 73 个工具，支持 OAuth 登录。适用于 Claude Code、Claude、Cursor、Codex、Gemini CLI 和 GitHub Copilot。各客户端的设置方法见 [docs/mcp.md](docs/mcp.md)。
- **[CLI](cli/README.md)。** `cloudmail` 命令适用于 macOS、Linux 和 Windows，可从 [releases](https://github.com/cloudmail-hq/cloudmail/releases) 页面下载。在终端中运行时输出表格，在管道中运行时输出 JSON。
- **SDK。** 提供 [TypeScript](sdk/typescript/README.md)（`npm install @cloudmail/sdk`）和 [Python](sdk/python/README.md)（`pip install cloudmail`）客户端，类型根据 API 的 OpenAPI 文档生成。
- **[REST API](https://trycloudmail.com/features/email-api) 和 webhook。** 支持幂等键、实时事件和签名 webhook。参考文档：[trycloudmail.com/docs](https://trycloudmail.com/docs)。

将 Claude Code 连接到你的邮箱：

```bash
claude mcp add --transport http cloudmail https://mail.example.com/mcp
```

使用 TypeScript SDK 在代码中发信，并处理正在等待批准的发信：

```ts
import { Cloudmail, isPendingApproval } from "@cloudmail/sdk";

const mail = new Cloudmail({ baseUrl: "https://mail.example.com", token: process.env.CLOUDMAIL_TOKEN! });

const result = await mail.mail.send("support@example.com", {
  to: "customer@example.org",
  subject: "Your order shipped",
  markdown: "It's on the way. **Tracking:** [ZX123](https://example.com/t/ZX123)",
});
if (isPendingApproval(result)) console.log("held:", result.approval_url);
```

默认情况下，[来自智能体和 API 令牌的发信需要等待人工批准](https://trycloudmail.com/features/agent-send-approval)，而且智能体不能批准自己的发信。

## cloudmail vs Google Workspace and Microsoft 365
cloudmail 与 Google Workspace、Microsoft 365 对比

| | cloudmail | Google Workspace | Microsoft 365 |
| --- | --- | --- | --- |
| 邮件存储位置 | 你的 Cloudflare 账户 | Google 的数据中心 | Microsoft 的数据中心 |
| 付费方式 | 一次性支付 $9 或 $29，另需为整个账户每月向 Cloudflare 支付约 $5 | 按人按月 | 按人按月 |
| 使用自己的域名收发邮件 | 是 | 是 | 是 |
| 共享收件箱 | 带角色的共享邮箱 | Google 群组和委派 | 共享邮箱 |
| AI | 内置，运行在你账户中的 Workers AI 或你自己的网关上 | Gemini，取决于套餐 | Copilot，取决于套餐和附加组件 |
| 供 AI 智能体使用的邮箱 | 每个代理一个独立地址，拥有自己的令牌和发送规则 | 每个代理一个付费席位，或通过 API 访问某个人的邮箱 | 通过 Microsoft Graph 使用用户邮箱或共享邮箱 |
| AI 智能体的访问方式 | MCP 服务器、Agent Skill、CLI、SDK 和 REST | Gmail API | Microsoft Graph API |
| 日历和联系人 | 按邮箱提供，可在 Web 应用中使用，也可通过 CalDAV 和 CardDAV 使用，支持邀请和 RSVP，并提供包含所有邮箱的目录。不支持共享日历或空闲/忙碌状态 | 是 | 是 |
| 文档、通话 | 否 | 是 | 是 |
| 手机和桌面邮件应用 | iPhone、iPad 和 Android 邮件应用通过 Exchange ActiveSync 使用，包含日历和联系人。桌面邮件应用可借助可选的桥接服务通过 IMAP 阅读和归档邮件；暂不支持从桌面应用发信 | 是 | 是 |
| 源代码 | 公平源码（Fair source），公开 | 专有 | 专有 |
| 由谁运行 | 你 | Google | Microsoft |

完整对比：[Google Workspace](https://trycloudmail.com/compare/google-workspace)、[Microsoft 365 和 Outlook](https://trycloudmail.com/compare/microsoft-365)、[Fastmail](https://trycloudmail.com/compare/fastmail)、[Proton Mail](https://trycloudmail.com/compare/proton-mail)、[Front](https://trycloudmail.com/compare/front)、[Help Scout](https://trycloudmail.com/compare/help-scout)、[Missive](https://trycloudmail.com/compare/missive)、[AgentMail](https://trycloudmail.com/compare/agentmail) 和 [Mailcow](https://trycloudmail.com/compare/mailcow)。

## Replacing Gmail "Send mail as"
替代 Gmail 的“Send mail as”（以此地址发送邮件）功能

Gmail 会保留针对非其托管地址的“Send mail as”功能：Google 已在 2026 年 12 月撤回了移除它的计划。2027 年 1 月在网页版 Gmail 上停止的是“Check mail from other accounts”（通过 POP 收取其他账号的邮件）和 Gmailify。如果你的域名通过 Cloudflare Email Routing 将邮件转发到 Gmail，可以改用 cloudmail 通过 Email Routing 收信，让这个域名拥有自己的邮箱，再通过 Cloudflare Email Service、Amazon SES 或 Resend 以你自己的地址发信。[哪些会变、哪些不变，以及各方案的费用](https://trycloudmail.com/gmail-send-as-alternative)。

## Deploy
部署

[![部署到 Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/cloudmail-hq/cloudmail)

<table>
  <tr>
    <td width="50%" valign="top" align="center">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/deploy-demo-dark.svg">
        <img src="docs/images/deploy-demo.svg" alt="一键将 cloudmail 部署到 Cloudflare，然后进行引导式设置" width="100%">
      </picture>
      <br><strong>一键部署</strong>
    </td>
    <td width="50%" valign="top" align="center">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/domains-demo-dark.svg">
        <img src="docs/images/domains-demo.svg" alt="在 cloudmail 中添加第二个邮件域名并验证其 DNS 记录" width="100%">
      </picture>
      <br><strong>添加域名并验证其 DNS</strong>
    </td>
  </tr>
</table>

一键部署，然后在应用中完成引导式设置：

1. **部署。** 该按钮会将此仓库复制到你的 GitHub 或 GitLab 账户，并创建 Worker、R2 存储桶、KV 命名空间、Vectorize 索引、Durable Objects 和 Workers AI 绑定。保留建议的名称。`SETUP_TOKEN` 和 `AUTH_SECRET` 各自填入一次 `openssl rand -base64 32` 的输出，并将设置令牌（setup token）保存在密码管理器中。其余字段留空。
2. **创建所有者。** 打开新的 `workers.dev` 地址。它会跳转到 `/setup`，在那里用设置令牌创建你的所有者账户。
3. **连接 Cloudflare。** 点击 **Create token**（创建令牌）：Cloudflare 控制台会打开，并已填好所需权限。将令牌粘贴回应用。下一步会显示你的 7 天免费试用；如果你已有[许可证密钥](#pricing)，请在那里粘贴。
4. **检查并应用。** 选择你的域名。应用会显示一份计划，列出它将自行完成的操作（开启 Email Routing、将 catch-all 指向此 Worker、设置发信、添加仅监控的 DMARC 记录）、需要你确认的操作（任何会更改你现有记录的操作，例如其他服务商的 MX 记录），以及必须由你手动完成的操作。应用该计划，创建一个邮箱，然后向它发送一封测试邮件。

开始之前，请先在控制台中开启一次 R2；如果目前由其他服务商处理该域名的邮件，请先迁移你的旧邮件。完整指南（包括命令行部署方式和供 AI 智能体使用的提示词）见 **[docs/self-deploy.md](docs/self-deploy.md)**。遇到问题请查看：**[docs/troubleshooting.md](docs/troubleshooting.md)**。

### Deploy with an AI agent
使用 AI 智能体部署

将以下内容粘贴到具有终端访问权限的 AI 智能体中（Claude Code、Codex、Cursor 等）：

```text
Install cloudmail from https://github.com/cloudmail-hq/cloudmail on my Cloudflare account.

1. Read README.md, docs/self-deploy.md and wrangler.jsonc first.
2. Ask me for my Cloudflare account ID and a deploy API token, using a secret input.
   Use them only as CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN for Wrangler.
   Never print them, commit them, write them to a tracked file, or pass them as
   command arguments.
3. Keep the Worker name exactly "cloudmail". Create the Vectorize index
   "cloudmail-semantic" if it does not exist:
   npx wrangler vectorize create cloudmail-semantic --dimensions=1024 --metric=cosine
4. Run `npm ci`, then `npm run deploy` (it also creates the R2 bucket, the KV
   namespace and the Vectorize metadata index), then `npm run secrets -- --deploy`
   to upload SETUP_TOKEN and AUTH_SECRET. Tell me the setup token it prints, once.
5. Give me the app URL. I will open /setup, create the owner account and connect
   my Cloudflare token in the app. The 7-day free trial starts by itself.
```

部署令牌需要在目标账户上拥有 **Workers Scripts Edit**、**Workers R2 Storage Edit**、**Workers KV Storage Edit**、**Vectorize Edit** 和 **Account Settings Read** 权限。它与你粘贴到应用中的令牌是两个不同的令牌。

## Pricing
价格

cloudmail 采用公平源码（fair source）模式，代码公开。每个新部署可免费运行 7 天。此后需要许可证密钥才能继续运行，许可证一次性付费。

| | Solo | Unlimited |
| --- | --- | --- |
| 价格 | 一次性 **$9** | 一次性 **$29** |
| 域名 | 1 | 无限 |
| 部署 | 1 | 1 |
| 邮箱和用户 | 无限 | 无限 |
| 更新 | 所有 1.x 版本 | 所有 1.x 版本 |
| | [**购买 Solo**](https://licence.trycloudmail.com/cloudmail/buy/solo) | [**购买 Unlimited**](https://licence.trycloudmail.com/cloudmail/buy/unlimited) |

支付由 Dodo Payments 处理。密钥会通过电子邮件发送给你。参见[许可证](#licence)。

<p align="center">
  <a href="https://trycloudmail.com/pricing"><img src="docs/images/button-pricing.svg" alt="在 trycloudmail.com 查看价格" height="44"></a>
</p>

## Cost and plan requirements
费用与套餐要求

我们不向你收取任何月费。Cloudflare 直接向你的账户计费。

**常规配置下，整个账户每月向 Cloudflare 支付约 $5，不按用户计费：** 即 [Workers Paid 套餐](https://developers.cloudflare.com/workers/platform/pricing/)。该套餐每月包含 3,000 封发送邮件，超出部分每 1,000 封 $0.35（[Email Service 定价](https://developers.cloudflare.com/email-service/platform/pricing/)）。

能否在 Workers Free 套餐上运行？部分可以。我们在一个新的 Free 账户上部署了它（2026 年 11 月），结果如下：

| | Workers Free | Workers Paid |
| --- | --- | --- |
| 部署（Worker、7 个 SQLite Durable Objects、R2、KV、Vectorize + 元数据索引、速率限制、cron） | 可用 | 可用 |
| 接收邮件（通过 Email Routing 转到 Worker） | 可用，无限制 | 可用，无限制 |
| 通过 **Cloudflare Email Sending** 发信 | **不可用。** 只能发送到你自己已验证的地址。发给其他任何人的邮件都会失败，并返回 `E_RECIPIENT_NOT_ALLOWED` | 可发送给任何收件人。每月包含 3,000 封 |
| 通过你自己的 **Resend** 或 **Amazon SES** 账户发信 | 可用（已测试）。按它们各自的定价收费；Resend 免费层为每天 100 封 | 可用 |
| 每个请求的 CPU 时间 | 文档标注为 10 ms。创建所有者用了约 200 ms，一次登录用了约 110 ms，两者都成功了，但 Cloudflare 可能会强制执行该限制；大邮件和 AI 任务需要更多时间 | 最长 5 分钟 |
| 每日上限 | 100,000 次请求，Durable Object 请求和写入行数各 100,000，Workers AI 10,000 neurons。超出后，请求会失败，直到 00:00 UTC | 超出宽裕的每月免费额度后按用量计费 |
| R2 | 10 GB 免费，但必须在控制台中开启 R2，开启时可能会要求提供付款方式 | 相同 |

因此，**Free + Resend 或 SES** 可以满足一个人、邮件量较少的使用场景。如果是团队使用，或要使用 Cloudflare 自己的发信服务，请选择 Workers Paid。来源：[Workers 限制](https://developers.cloudflare.com/workers/platform/limits/)、[Email Service 定价](https://developers.cloudflare.com/email-service/platform/pricing/)、[Durable Objects 定价](https://developers.cloudflare.com/durable-objects/platform/pricing/)、[Workers AI 定价](https://developers.cloudflare.com/workers-ai/platform/pricing/)、[Vectorize 定价](https://developers.cloudflare.com/vectorize/platform/pricing/)、[R2 定价](https://developers.cloudflare.com/r2/pricing/)。

你还需要一个使用 Cloudflare DNS 的域名（Cloudflare 将每个域名的 Email Routing 规则限制为 200 条；使用 catch-all 可避免为每个地址单独设置规则）。

## Architecture
架构

```
 Internet mail ──> Cloudflare Email Routing ──catch-all──┐
                                                          v
 Browser / phone ───────────────────────────────> cloudmail Worker (Hono API + React Router SSR)
 CLI, SDKs, MCP clients ──────────────────────────>   │
                                                       ├─> MailboxDO        one SQLite database per mailbox
                                                       ├─> AuthDO           accounts, sessions, tokens, domains, licence
                                                       ├─> EmailAgent DO    the assistant (Agents SDK)
                                                       ├─> WebhookDO, EventsDO, AssistantDO, EmailMCP
                                                       ├─> R2               raw messages, attachments, exports
                                                       ├─> Vectorize        semantic search (one namespace per mailbox)
                                                       ├─> Workers AI       summaries, triage, embeddings
                                                       └─> Email Service / Amazon SES / Resend  ──> outbound mail
```

- **你的账户，你的数据。** 上图中的每项资源都在你的 Cloudflare 账户中。各个邮箱在存储层面相互隔离。
- **技术栈。** 前端使用 React 19、React Router 7、Tailwind CSS 4、TanStack Query 和 TipTap；Worker 端使用 Hono、Durable Objects（SQLite）、R2、KV、Vectorize、Workers AI 和 Agents SDK。
- **许可证签到（licence check-in）。** 这是唯一发往我们的请求。免费试用期间会发送部署 ID（deployment id）、主机名、Cloudflare 账户 ID 和应用版本，用于开始试用，并每天重新读取一次试用日期。有许可证时，激活时发送一次许可证密钥，之后每天刷新一次，发送同样的信息。此外，无论是否有人登录，每个部署每天都会发送一次部署 ID、地址、应用版本和许可证状态。参见 [Licence](#licence)（许可证）。

## Upgrade, back up, uninstall
升级、备份、卸载

- **升级。** 每次发布新版本时，你的仓库副本都会收到一个拉取请求（由 **cloudmail update** 工作流创建）。合并后，Workers Builds 会进行部署。你在 `wrangler.jsonc` 中的配置值和你自己的代码改动都会保留，数据迁移会自动运行。如果使用 GitLab 或命令行，请运行 `npm run update`。**Settings → Updates**（设置 → 更新）会显示新功能和变更。详情：[docs/upgrade.md](docs/upgrade.md)，发布说明：[CHANGELOG.md](CHANGELOG.md)。
- **备份。** 通过 Settings → Account & security → Your data → **Export**（设置 → 账户与安全 → 你的数据 → 导出）可以得到一个 zip 文件，其中每个邮箱对应一个 `.mbox` 文件（管理员导出时包含所有邮箱）。请在升级前备份，并定期备份。[详情](docs/upgrade.md#back-up)。
- **卸载。** 先把你域名的邮件指向其他地方，然后导出数据、停用许可证，最后删除 Worker、存储桶（bucket）、KV 命名空间和索引。[检查清单](docs/upgrade.md#uninstall)。

## Security
安全

- 登录功能是内置的，包括 scrypt 密码哈希、通行密钥（passkey）、带恢复码的 TOTP 双因素认证、按账户的锁定和速率限制，以及可选的 Turnstile。敏感数据（2FA、已存储的令牌、导入密码）在静态存储时使用 `AUTH_SECRET` 加密。
- 邮件正文会经过清理（sanitise），并在沙箱框架中渲染。远程图片只有在你允许后，才会通过签名代理获取。
- 默认情况下，智能体（agent）和 API 令牌发起的发送会先暂扣，等待人工批准。智能体凭据不能批准它自己发起的发送。
- 完整的安全模型见 [docs/reference.md](docs/reference.md#security-model)，其中包括授权规则和入站邮件的信任机制。面向运维人员的安全事件检查清单见 [docs/security/breach-runbook.md](docs/security/breach-runbook.md)。

**报告漏洞。** 请不要提交公开 issue。请使用 [Security 标签页](https://github.com/cloudmail-hq/cloudmail/security)上 GitHub 的 **Report a vulnerability** 按钮，或发送邮件至 security@trycloudmail.com。我们会在三个工作日内回复。如果报告者愿意，我们会公开致谢。

## Questions
常见问题

**cloudmail 能替代 Google Workspace 或 Microsoft 365 吗？** 就邮件而言可以。它提供使用你自己域名的邮箱、共享收件箱、搜索和手机应用，还包含日历和联系人。文档和通话需要使用其他工具。

**我的邮件存储在哪里？** 存储在你的 Cloudflare 账户中。每个邮箱有一个数据库，附件存放在你的 R2 存储桶中。

**运行它要花多少钱？** 前 7 天免费。许可证为一次性付费 $9 或 $29。Cloudflare 按整个账户向你收费，每月约 $5，与使用人数无关。参见 [Cost and plan requirements](#cost-and-plan-requirements)（费用与套餐要求）。

**能在 Outlook 或 Apple Mail 中读取邮件吗？** iPhone、iPad 和 Android 上的邮件应用可以，它们通过 Exchange ActiveSync 连接。在 Settings → Account & security → App passwords（设置 → 账户与安全 → 应用专用密码）中创建一个应用专用密码，再用它添加一个 Exchange 账户。该账户还会带上这个邮箱的日历和联系人。管理员启用 IMAP 并运行 [IMAP 桥接](docs/imap.md)后，Mac 上的 Apple Mail、Outlook 和 Thunderbird 可以通过 IMAP 读取和归档邮件。目前还不支持从这些客户端发送邮件。

**AI 智能体能自行发送邮件吗？** 只有在你允许时才可以。默认情况下，智能体的每次发送都要等待人工处理。智能体邮箱可以自行向你允许的收件人发送邮件。

**能把旧邮件迁移进来吗？** 可以。支持从 Google Takeout、`.mbox` 和 `.eml` 文件导入，也可以通过 IMAP 从你当前的邮件服务商导入。

## Support
支持

- **网站：** [trycloudmail.com](https://trycloudmail.com)，包括[功能导览](https://trycloudmail.com/features)、[价格](https://trycloudmail.com/pricing)和 [API 文档](https://trycloudmail.com/docs)。
- **文档：** [自行部署](docs/self-deploy.md)、[故障排查](docs/troubleshooting.md)、[升级](docs/upgrade.md)、[参考](docs/reference.md)。
- **Bug：** [GitHub issues](https://github.com/cloudmail-hq/cloudmail/issues)。切勿在其中粘贴令牌、密钥或许可证密钥。
- **问题与想法：** [GitHub discussions](https://github.com/cloudmail-hq/cloudmail/discussions)。[路线图](https://github.com/cloudmail-hq/cloudmail/discussions/1)也在那里。
- **参与贡献：** [CONTRIBUTING.md](https://github.com/cloudmail-hq/cloudmail/blob/main/CONTRIBUTING.md) 介绍了如何在你的电脑上运行 cloudmail，不需要 Cloudflare 账户或许可证密钥。可以从 [good first issue](https://github.com/cloudmail-hq/cloudmail/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) 开始。你的第一个被合并的拉取请求可以换取一个免费的 Unlimited 许可证。
- **许可证与购买帮助：** support@trycloudmail.com，请附上你下单时使用的邮箱地址。

## Licence
许可证

cloudmail 是 fair source（公平源码）软件，采用 [Fair Core License](LICENSE) 许可：

- 代码公开。你可以阅读和修改代码，并自行运行以供自己使用。
- 新部署可免费运行 7 天。此后，继续运行需要许可证密钥（[价格](#pricing)）。一个密钥对应一个部署。Solo 授权用于一个域名，Unlimited 不限域名数量。
- 许可证不允许移除或绕过许可证密钥检查，也不允许将 cloudmail 作为竞争性产品或服务提供给他人。
- 每个版本在发布两年后，以 Apache 2.0 许可证开源。

### How the licence check works
许可证检查的工作方式

- **免费试用。** 没有许可证的部署会在首次有人登录时，请求许可证服务器开始试用。部署未被打开期间，7 天不会开始计算：cron 只会重新读取已经开始的试用（每天一次），从不启动试用。请求会发送该部署的 id、主机名、Cloudflare 账户 id（`CF_ACCOUNT_ID`，连接账户后则为已连接的账户）以及应用版本，并取回一份签名声明，写明试用的开始时间和结束时间（7 天之后）。应用会像校验许可证令牌一样离线校验该声明，并向管理员显示剩余天数的横幅。试用期间没有任何功能限制。
  - 许可证服务器按部署 id、主机名和 Cloudflare 账户记录试用。在同一地址或同一账户中重新部署，会延续第一次的试用，不会开始新的试用。
  - 7 天结束后，部署会锁定（见下文 "When locked"（锁定时）），直到激活密钥为止。不会删除任何数据，邮件也会继续接收。
  - 如果新部署首次请求时无法连接许可证服务器，该部署会保持锁定，并在下一次请求时再次询问，最多每分钟一次。声明存储之后，试用期间无需再联系服务器。
- **激活。** 管理员在引导向导中（**Connect Cloudflare** 之后）或在 **Settings → Licence** 中粘贴许可证密钥。应用会把密钥连同该部署的 id、主机名和已连接的 Cloudflare 账户 id 一起发送给许可证服务器，只发送一次，并取回一个绑定到该部署和主机的签名令牌。只有令牌会被存储，存储在 auth Durable Object 中。密钥从不会被存储或写入日志。
- **检查。** 应用使用 `shared/licence-keys.ts` 中内置的公钥离线验证令牌，运行时从不获取密钥。每 5 分钟运行的 cron 每天刷新一次令牌，`refresh_after` 之后的第一个请求也会刷新令牌。令牌有效期为 30 天，每次刷新时延长。这是一次签到（check-in），不是续费：无需再次付费。
- **每日签到。** 每个部署每天通过 cron 向 `licence.trycloudmail.com` 发送一次部署 id、地址（主机名；尚未知道时为空）、应用版本和许可证状态（例如 `trial` 或 `active`）。部署后的第一次 cron 运行就会发送，无论是否有人登录，以便我们统计部署数量。服务器的答复不会改变任何东西：调用失败时，应用会等到第二天再发送，许可证状态保持不变。
- **检查失败时。** 应用继续工作，并持续重试。如果无法连接许可证服务器，或服务器返回错误，已激活的部署无论这种情况持续多久都不会锁定：你的邮件不依赖我们的服务器是否在线。令牌超过 30 天后，管理员会看到横幅 "The licence server can't be reached"（无法连接许可证服务器），其他一切不变。
- **会导致锁定的情况。** 许可证服务器答复许可证已失效：已被撤销（争议败诉、停用，或密钥已转移到另一个部署）。没有许可证的部署会在免费试用结束时锁定。
- **仍需许可证服务器的操作。** 开始免费试用、激活密钥、将许可证迁移到新部署或新主机名，以及从 Solo 升级到 Unlimited。
- **自定义 `LICENCE_SERVER_URL`。** 将此变量设置为其他服务器的部署会有截止期限：令牌的 30 天过后，横幅再倒计时 7 天，然后应用锁定。
- **锁定时：**
  - 界面只显示一个页面，"Your free trial has ended"（你的免费试用已结束）或 "Activate your licence"（激活你的许可证）：管理员会看到 Buy（购买）按钮和密钥输入框，其他人会看到 "Ask your admin"（请联系你的管理员）。API、MCP 和令牌调用返回 402 `licence_required`。
  - 收到的邮件**始终会被接收并存储**，因此不会退信。转发、自动回复、AI 分拣、推送通知和 webhook 会暂停。
  - 发送停止。到期的定时发送会被保留，在激活后发出。序列步骤保持待处理状态。
  - 面向收件人的链接继续有效：退订、跟踪、隐私页面和产品徽标。
  - 密码重置仍然可用，因此管理员始终可以登录并激活。
- **迁移或释放名额。** **Settings → Licence → Deactivate**（需提供密钥）会在许可证服务器上释放该部署占用的名额。随后该部署回到免费试用状态，而此时试用通常已经结束，因此会锁定。
- **从源码构建。** 检查是每次构建的一部分，没有任何设置可以关闭它。


### Licence and trademarks
许可证与商标

cloudmail 采用 Fair Core License 1.0 版许可，未来许可证为 Apache 2.0（FCL-1.0-ALv2）；参见 [LICENSE](LICENSE)。第三方许可证文本位于 [LICENSES/](LICENSES/Apache-2.0.txt)：界面的配色和布局改编自 [Zero](https://github.com/Mail-0/Zero)（MIT，[LICENSES/MIT-Zero.txt](LICENSES/MIT-Zero.txt)），Geist 字体采用 SIL Open Font License（[LICENSES/OFL-1.1-Geist.txt](LICENSES/OFL-1.1-Geist.txt)）。

cloudmail 与 Cloudflare、Google 或 Microsoft 无关联，也未获得其认可或赞助。Cloudflare 是 Cloudflare, Inc. 的商标。Google Workspace 是 Google LLC 的商标。Microsoft 365 和 Outlook 是 Microsoft Corporation 的商标。

<div align="center">
  <h3>在你自己的 Cloudflare 账户中运行公司邮箱</h3>
  <p>
    <a href="https://trycloudmail.com/pricing"><img src="docs/images/button-buy.svg" alt="购买 cloudmail 许可证，$9 起" height="44"></a>
    &nbsp;
    <a href="https://trycloudmail.com"><img src="docs/images/button-site.svg" alt="访问 trycloudmail.com" height="44"></a>
  </p>
</div>
