---
name: tga-skill-installer
description: 从网上装一个现成的 skill，比如 GitHub 上 anthropics/skills、openai/skills 仓库里的。用户要求装、下载、添加某个 skill 时用；用户没要求时不要用，也不要提议装。
---

# 装网上的 skill

只在用户要求时装。下面说的"skill 文件夹"，是系统提示里列 skill 时写的那个文件夹（服务器上是 /workspace/skills/）。

## 1. 弄清楚装哪个

- 一个 skill 是一个文件夹，里面有 SKILL.md。要知道它在哪个仓库、仓库里的哪个文件夹，比如 https://github.com/anthropics/skills 里的 `skills/pdf`。
- 用户没说具体是哪个时，先找几个合适的（用 web_search，或者看上面两个仓库），列出来让用户选，不要自己挑一个装上。

## 2. 只下载那一个文件夹

先下载到 /tmp 下的临时文件夹，看过再放进 skill 文件夹：

```bash
rm -rf /tmp/skill-src
git clone --depth 1 --filter=blob:none --sparse https://github.com/anthropics/skills /tmp/skill-src
git -C /tmp/skill-src sparse-checkout set skills/pdf
```

克隆不了时，下载仓库的压缩包（`https://github.com/<所有者>/<仓库>/archive/refs/heads/<分支>.tar.gz`），只解出那一个文件夹。

## 3. 装之前先看

- SKILL.md 开头那段的 name 和 description。
- 正文和它带的脚本（scripts/ 等）：会做什么，会不会联网、删文件、往外发数据。
- 许可：仓库或文件夹里的 LICENSE，或者开头那段的 license。
- 要密钥、要登录账号才能用的（比如要填 API key）：告诉用户 TGA 现在还不支持，不装。
- 看到可疑的做法（比如把文件发到不明的地址，下载并运行别处的脚本）：告诉用户，用户同意了再装。

## 4. 放进 skill 文件夹

- 文件夹名和开头那段的 name 一样：`<skill 文件夹>/<name>/`。
- 已经有同名的文件夹时，先问用户：覆盖，还是换个名字。
- 复制过去，不要用符号链接（链接放的 skill 加载不上）。
- 删掉 /tmp 下的临时文件夹。

## 5. 依赖

- 手册里要求先装的软件和包，照着装（pip、npm、apt）。其余的用到时缺了再装。
- 在 SKILL.md 正文的最前面加一行"依赖：……"，写清要什么，比如"依赖：Python 包 pypdf、pdfplumber（pip）"。这台电脑重建以后，装过的软件都会清掉，看这一行就知道要重装什么。不要改开头那段，改坏了就加载不上。

## 6. 告诉用户

装了什么、从哪装的、它能做什么、它的脚本会做什么、许可是什么、要什么依赖。

## 装完以后

- 下一次请求，系统提示的 skill 目录里会出现它。没有出现时，看目录末尾"这些文件夹没能加载成 skill"写的原因，改好再看。
- 有的 skill 是照别的产品（比如 Claude Code）写的，会提到 TGA 没有的工具（比如 Skill、Task 工具）。用的时候换成 TGA 的做法：读文件用 read，跑命令用 bash，派人做事用 subagent。
