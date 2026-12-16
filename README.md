# GPT 接码

首页支持真实短效卡密取号、自动查码、换号、恢复查询、旧号码到期查询和二次接码。左侧及图表继续读取服务方全站的公开统计。

## 本机运行

需要 Python 3.10+，无需安装第三方依赖。把 API Key 配置为环境变量 GIEMA_API_KEY，或在项目根目录新建 .env：

```dotenv
GIEMA_API_KEY=你的接口密钥
```

API Key 属于开发者账号，不是用户填写的短效卡密。不要把真实密钥写进 HTML、JS 或提交到 Git。项目 .gitignore 和 Docker 镜像构建白名单均排除了 .env。

运行 `python -B serve.py --open`，或双击“启动预览.cmd”。默认访问 http://127.0.0.1:8786/ 。

## 接码流程

1. 等待页面显示“服务已连接”，选择可用渠道，填写用户自己的短效卡密。渠道二按服务配置提供美国 / 英国国家选项。
2. 点击“获取新号码”，在确认弹窗中核对渠道、国家和出号次数后提交。取消不会取号。页面按服务配置的 poll_seconds 查询，收到验证码、任务结束或卡密核销后停止。
3. 只有服务返回 canChange=true 且冷却结束才允许换号，换号同样需要确认，请求携带最新 attempt。等待旧号码处理时继续查询。跨渠道或国家切换到 replace_ready 后，点击“继续取号”。切换选择不会被后台轮询覆盖。
4. 请求超时后先点击“恢复 / 查询”，避免重复提交。刷新页面后重新填入原卡密，恢复当前任务。
5. “旧号码 / 到期查询”只查询最近最多 10 个号码，不创建收码任务。“二次接码”使用独立弹窗，在里面查询原卡的历史号码、填写一张新卡并查看本次新验证码。主任务存在或已经完成时仍能打开，两个任务分别保存恢复记录。关闭弹窗暂停二次任务轮询，重新打开可以继续；刷新后填写同一张新卡并恢复，无需重新输入手机号。原号码归属由服务端核验，服务方原网页的历史号码可能需返回原浏览器操作。
6. 页面关闭、超时或停止查看不代表上游取消任务或退款。二次接码目前没有主动取消接口。

卡密和 API Key 不保存在浏览器存储中。浏览器标签页的 sessionStorage 只保留会话标识、卡密哈希、渠道与次数。API Key 由服务端用于 Bearer 鉴权，不返回前端。配置丢失或密钥失效时显示具体原因，不生成演示号码。

## Cloudflare Workers（默认部署）

默认使用普通 Workers 和静态资源，不需要 Docker 或 Containers 付费计划。页面、公开统计和真实接码接口全部由同一个 Worker 提供。

连接 GitHub 仓库到 Workers Builds，Worker 名称填写 sms-inbox-preview，生产分支选择 main，根目录填写 /，构建命令留空，部署命令填写 npx wrangler deploy。Wrangler 会自动运行 npm run build:pages 并绑定 ASSETS；服务端代码不会作为静态文件上传。

在 Worker 设置中的“运行时变量和密钥”添加生产环境 Secret GIEMA_API_KEY 并部署，使密钥生效。不要只在构建变量中添加。首次验证 /api/sms/config 返回 configured=true 后再进行取号。

本机发布：npm ci，随后 npx wrangler login、npx wrangler secret put GIEMA_API_KEY、npm run deploy。以后推送到 main 将自动部署。

## Cloudflare Pages

直接上传完整的 sms-inbox-cf-pages.zip，保留根目录的 _worker.js。部署后在 Pages 项目的 Settings → Variables and Secrets 中设置 Secret GIEMA_API_KEY，再重新部署，使密钥绑定生效。

在 Pages 的运行时兼容性标志中添加 fetch_redirect_error，使服务端可以拒绝上游重定向。普通 Workers 和 Containers 的配置文件已包含该标志。

页面、只读统计和真实业务接口由打包后的 _worker.js 提供。已有源码修改后运行：

```sh
npm ci
npm run build:pages
```

上传 .pages-dist 目录，或用 Wrangler 发布该目录。

## Cloudflare Containers

Containers 需要开通 Workers 付费计划。默认部署不使用容器，容器配置单独保存在 wrangler.containers.jsonc。需要容器时连接 Cloudflare Workers Builds，Worker 名称为 sms-inbox-preview，构建命令留空，部署命令填写 npx wrangler deploy --config wrangler.containers.jsonc。

在 Worker 的 Settings → Variables and Secrets 添加 Secret GIEMA_API_KEY。首次部署可不填真实卡密，只检查 /api/sms/config 是否返回 configured=true。/health 只表示服务运行，不证明密钥有效。

本机部署需要 Node.js 22.19+ 和运行中的 Docker Linux 引擎：

```sh
npm ci
npx wrangler login
npx wrangler secret put GIEMA_API_KEY
npm run check:image
npm run deploy:containers
```

真实接码接口在 Worker 层转发。卡密、浏览器 Cookie 和无关请求头不会送进容器。容器运行 Python 静态服务和公开统计代理。

## 数据及接口

- 短效业务使用 https://giema.nxfl.eu.cc/api/v1/store/config、start、status、rotate。
- 旧号码和二次接码使用 /api/v1/rebind/lookup、start、status。
- 全站统计使用服务方 /api/store/card-activity 和 /api/store/success-stats，和某张卡密的剩余额度无关。
- 网络异常不自动重复 start、rotate、rebind/start。429 保留 Retry-After，409 提示恢复最新状态。
- 上游请求地址和业务路由固定，返回字段经过白名单处理。源码、密钥文件和开发者入口不对用户开放。

## 验证

```sh
python -B -m unittest discover -s tests -v
npm test
npm run check
npm run build:pages
```

tests/mock_app.py 是完全离线的浏览器流程测试服务，只接受 TEST_CARD、NEW_CARD、TIMEOUT_CARD，不访问外部接口。它不包含在生产镜像或 Pages 包中。

本次已验证真实配置鉴权。取号、收码、换号、刷新恢复、二次接码和超时恢复通过离线接口及浏览器验证，没有使用真实短效卡密消费额度。

[服务方接口文档](https://giema.nxfl.eu.cc/developer) · [Cloudflare 容器部署](https://developers.cloudflare.com/containers/guides/deploy/)
