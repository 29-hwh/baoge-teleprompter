# 双机遥控 · 中继服务

一台手机提词，另一台手机开网页当遥控器。这个目录就是中间那台服务器。

```
tools/remote-relay/
├── relay-core.js      纯逻辑：房间、限流、去重、路由（可单测，不碰网络）
├── server.js          HTTP 静态页 + WebSocket 中继
├── public/rc.html     遥控端（另一台手机打开这个页面）
└── package.json       唯一依赖 ws
```

服务器**不保存任何台本内容**，只转发 1 字节按键码；不落盘日志、不做历史回放。

---

## 一、本机先跑通（5 分钟）

```bash
cd tools/remote-relay
npm install --omit=dev
node server.js          # 默认 0.0.0.0:8787
```

验证：

```bash
curl http://127.0.0.1:8787/healthz
# {"ok":true,"rooms":0,"hosts":0,"remotes":0,"uptime":3}

open http://127.0.0.1:8787/     # 遥控页
```

两台手机要能互相看到这个地址。开发阶段最简单的做法：电脑和两台手机连同一个 Wi-Fi，
用电脑的局域网 IP（如 `ws://192.168.3.50:8787/ws`）。

---

## 一·五、正式版最省钱的部署：微信云托管（推荐）

自建 wss 有两个硬门槛：**域名必须 ICP 备案**、还要配 443 证书。备案要等 1–20 天，
等于「能不能上线」被卡住。微信云托管绕开了这两个门槛：

- 小程序侧用 `wx.cloud.connectContainer`（基础库 ≥ 2.21.1）走微信私有协议，
  **不需要配置服务器域名、不需要备案**；
- 容器无访问时可缩到 0 个实例，不计 CPU/内存；
- 计费：CPU 0.055 元/(核·小时)、内存 0.032 元/(GB·小时)、公网流量 0.8 元/GB；
  首个环境送 3 个月额度（720 核·小时 + 1440 GB·小时 + 5GB 流量）。

按 0.25 核 / 0.5GB 跑满 1 小时 ≈ **0.03 元**；每天播 2 小时、一个月 60 小时 ≈ **2 元/月**。

### 部署步骤

1. 云托管控制台 → 新建服务，服务名填 `rc-relay`；
2. 代码来源选「本地代码 / Git」，构建方式选 **Dockerfile**（本目录已带）；
3. 「服务端口」填 **80**（和 Dockerfile 的 EXPOSE 一致，填错会 502）；
4. 实例副本数下限填 **0**，规格选最小（0.25 核 / 0.5GB）+ 开启弹性伸缩；
5. 部署完成后拿到公网域名，形如 `https://rc-relay-xxxx.ap-shanghai.run.tcloudbase.com`；
6. 填 `miniprogram/config.js`：

```js
REMOTE_CLOUD: {
  env: 'prod-3gk2xxxx',        // 云托管环境 ID
  service: 'rc-relay',          // 服务名
  publicUrl: 'https://rc-relay-xxxx.ap-shanghai.run.tcloudbase.com' // 遥控网页地址
}
```

### 三个必须知道的点

- **两条通道同时只能用一条**：填了 `REMOTE_CLOUD.env` 就走云托管，否则回落到 `REMOTE_RELAY`；
- **遥控网页仍走公网域名**：另一台手机打开的是 `publicUrl`，浏览器用普通 `wss://域名/ws?room=…`，
  与小程序端的私有协议**同时**连同一个容器，互不影响；
- **副本缩到 0 会有冷启动**：第一次配对大抵多等 3–10 秒。介意的话把副本下限设 1，
  0.25 核常驻约 10 元/月。

### 验证

```bash
curl https://你的域名/healthz
# {"ok":true,"rooms":0,"hosts":0,"remotes":0,"uptime":1,"rssMb":52,"heapMb":7,"cpuMs":40}
```

`rssMb / heapMb / cpuMs` 是给运维看的：房间数没涨但 RSS 一直涨，才说明有泄漏。

---

## 二、部署到自己的机器（NAS / 云主机）

### 方式 A：Docker

```dockerfile
# Dockerfile
FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY . .
EXPOSE 8787
CMD ["node", "server.js"]
```

```yaml
# docker-compose.yml
services:
  rc-relay:
    build: .
    container_name: rc-relay
    restart: unless-stopped
    ports:
      - "8787:8787"
    environment:
      - PORT=8787
```

```bash
docker compose up -d --build
```

### 方式 B：systemd（宿主机直接跑）

```ini
# /etc/systemd/system/rc-relay.service
[Unit]
Description=BaoGe Teleprompter Remote Relay
After=network.target

[Service]
WorkingDirectory=/opt/rc-relay
ExecStart=/usr/bin/node server.js
Restart=always
Environment=PORT=8787
User=nobody

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now rc-relay
```

### 反向代理（小程序必须走 wss / 443）

**Caddy**（自动 HTTPS，最省事）：

```
rc.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

**Nginx**（WebSocket 必须显式升级头，漏了会一直 400）：

```nginx
server {
    listen 443 ssl http2;
    server_name rc.example.com;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_read_timeout 3600s;   # 否则 60s 空闲就被切断
    }
}
```

---

## 三、接到小程序上

1. 打开 `miniprogram/config.js`，把中继地址填进 `REMOTE_RELAY`：

   ```js
   REMOTE_RELAY: 'wss://rc.example.com/ws',
   ```

2. 小程序后台 → 开发管理 → 开发设置 → 服务器域名 → **socket 合法域名** 加上 `rc.example.com`。
   这个域名必须是**已备案**的，正式版没有例外。

3. 开发阶段想用局域网地址（`ws://192.168.x.x:8787/ws`）：
   开发者工具 → 详情 → 本地设置 → 勾选「不校验合法域名」。
   ⚠️ 但这只在开发版/体验版有效，**正式版必须 wss + 备案域名**。

4. 手机上：首页右上角遥控图标（或设置页「双机遥控」）→ 开启 → 显示 8 位配对码。
   另一台手机打开 `https://rc.example.com/`，输入配对码即可。

---

## 四、协议

```
WS /ws?room=ABC123&role=host|remote
```

| 方向 | 消息 | 说明 |
|---|---|---|
| 客户端 → 服务端 | `{"t":"ping"}` | 心跳，服务端回 `pong` |
| 遥控机 → 服务端 | `{"t":"key","k":1}` | 按键码，见下表 |
| 服务端 → 主机 | `{"t":"key","k":1}` | 转发 |
| 服务端 → 双方 | `{"t":"peer","role":"remote","online":true}` | 有人上线/下线 |
| 主机 → 服务端 | `{"t":"state","s":"play","p":0.38,"f":3,"w":["…","…"]}` | 画面镜像：进度 + 当前行 + 附近行 |
| 服务端 → 遥控机 | `{"t":"state",...}` | 只发给遥控机，主机不回环 |
| 遥控机 → 服务端 | `{"t":"seek","d":3}` / `{"t":"seek","p":0.42}` | 拖画面（相对行）/ 拖进度条（绝对比例） |
| 服务端 → 主机 | `{"t":"seek","d":3}` / `{"p":…}` | 主机用 `_seekPx` 落位，和手势拖动同一条路径 |
| 服务端 → 客户端 | `{"t":"welcome","room":"ABC123","role":"host"}` | 加入成功 |
| 服务端 → 客户端 | `{"t":"err","code":"E_..."}` | 拒绝原因 |

| 码 | 动作 |
|---|---|
| `0x01` | 播放 / 暂停 |
| `0x02` | 加速一档 |
| `0x03` | 减速一档 |
| `0x04` | 回退 3 行 |
| `0x05` | 前进 3 行 |
| `0x06` | 回到开头 |
| `0x07` | 下一篇台本 |
| `0x08` | 镜像开关（与提词页菜单里「镜像」同一个开关） |

### 服务端限制（都是防刷，不是功能限制）

| 项 | 值 | 原因 |
|---|---|---|
| 单帧上限 | 8 KB | 最大包是带台词窗口的 state |
| 消息上限 | 4 KB | state 实测 1.2–2 KB，其余几十字节 |
| state 行数 | 24 行 | 超出截断，不整包丢 |
| 单行字符 | 120 | 同上 |
| 每连接速率 | 30 条/秒 | 正常手速 < 10 |
| 同键去重 | 40 ms | 网络重发不该算两次 |
| 每房间遥控机 | 3 台 | 多人协作够用，防刷 |
| 房间空闲回收 | 6 小时 | 防止 Map 只增不减 |

---

## 五、排错

| 现象 | 原因 | 处理 |
|---|---|---|
| 遥控页一直「重连中」 | 反向代理没配 WebSocket 升级头 | 检查 `proxy_set_header Upgrade / Connection` |
| 60 秒左右必断 | Nginx `proxy_read_timeout` 默认 60s | 调到 3600s |
| 小程序提示 `E_NOT_CONFIGURED` | `REMOTE_RELAY` 为空 | 填地址 |
| 小程序连不上，遥控页正常 | socket 合法域名没配 / 未备案 / 用了 ws 不是 wss | 后台加域名，正式版必须 wss |
| 提示「房间被占用」 | 同一个配对码被另一台提词机占用 | 点「换一个码」 |
| 按键有延迟 | 移动网络 RTT + 轮询心跳 | 主机页会显示实测 RTT，>300ms 换网络 |

---

## 六、实时画面（遥控机能看到念到哪）

提词机每 200ms 推一帧：**进度 + 播放状态 + 当前视线附近 ±7 行纯文本**。

- 不是视频流：小程序没有屏幕采集能力，这是**等价重绘**而非录屏；
- 只推窗口不推整篇：整篇几万字一次序列化就能卡住低端机；
- 位置不动就不发（位移 < 2px 且状态没变），播放时实际约 5 包/秒，流量几 KB/分钟；
- 遥控机上：拖画面 = 快进快退（按行算，跟手），轻点 = 暂停/继续，拖进度条 = 绝对跳转。

## 七、遥控页的镜像布局

遥控页右上角有个「镜像」开关，打开后**整排按钮左右对调**（减速跑到右边、加速到左边），
适合左手握机，或者动作方向和习惯相反的时候。

- 只镜像**位置**，不镜像文字：真把字翻过来谁也读不了，那是给镜子看的，不是给人看的。
- 选择记在浏览器本地，下次打开还是这个布局；链接上加 `?mirror=1` 可以强制打开。
- 和「提词镜像」是两个东西：前者管遥控页长什么样，后者管提词页上的字反不反。

## 八、安全边界

- **配对码就是凭证**：8 位、32 字符集 ≈ 1.1 万亿种，配合限流足够挡住瞎猜；
  但它是「房间号」不是密码，不要发给无关的人。
- 服务器不知道你是谁，也不知道稿子内容 —— 转发完即忘。
- 想彻底不让别人猜：点「换一个码」即可，旧码立刻失效。
- 需要更强隔离时，在反代上再加一层 Basic Auth 或 IP 白名单。
