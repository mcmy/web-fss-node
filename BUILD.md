# 发布文档

本文档记录 `web-fss` 更新后发布到 npm 的流程。

## 前置条件

- Node.js `>=18.17`
- npm 账号有 `web-fss` 包的发布权限
- 本机已经登录 npm

检查登录状态：

```bash
npm whoami
```

如果未登录：

```bash
npm login
```

## 发布前检查

安装依赖：

```bash
npm install
```

运行测试：

```bash
npm test
```

查看当前改动：

```bash
git status
```

确认即将发布的文件内容：

```bash
npm pack --dry-run
```

当前 `package.json` 使用 `files` 白名单发布，npm 包只会包含：

- `bin`
- `src`
- `index.js`
- `README.md`
- `README.zh-CN.md`
- `LICENSE`

如果新增了运行时必须依赖的文件，需要先加入 `package.json` 的 `files` 字段，再重新执行 `npm pack --dry-run` 确认。

## 更新版本号

不要手动重复发布同一个版本号。根据变更类型选择一个：

```bash
npm version patch
```

```bash
npm version minor
```

```bash
npm version major
```

建议：

- 修 bug、文档、小兼容改动：`patch`
- 新增向后兼容功能：`minor`
- 破坏性改动：`major`

`npm version` 会同时更新 `package.json`、`package-lock.json`，并创建一个 git tag。

## 发布到 npm

普通公开包发布：

```bash
npm publish
```

发布完成后验证：

```bash
npm view web-fss version
```

也可以用 `npx` 快速验证最新包：

```bash
npx web-fss --help
```

## 推送 git 记录和 tag

如果版本号是通过 `npm version` 更新的，发布后推送提交和 tag：

```bash
git push
git push --tags
```

## 常见问题

### 版本已存在

如果 `npm publish` 提示版本已经存在，说明当前 `package.json` 的 `version` 已经发布过。执行 `npm version patch`、`npm version minor` 或 `npm version major` 后再发布。

### npm 未登录或无权限

先确认当前账号：

```bash
npm whoami
```

再确认包信息：

```bash
npm view web-fss
```

如果账号没有权限，需要在 npm 包管理页面添加权限，或切换到有权限的账号。

### 发布内容缺文件

先执行：

```bash
npm pack --dry-run
```

如果运行时需要的文件没有出现在列表里，把它加入 `package.json` 的 `files` 字段后再发布。
