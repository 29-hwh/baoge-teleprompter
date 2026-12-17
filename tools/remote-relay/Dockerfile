# 双机遥控中继 —— 微信云托管用镜像
#
# 为什么用 80 端口：云托管控制台要填「服务端口」，默认就是 80；
# 容器里监听 80 可以少一次配置对不上导致的 502。
# server.js 读 process.env.PORT，本地跑仍是 8787（见 README）。
FROM node:20-alpine

WORKDIR /app

# 只要运行期依赖（ws），构建镜像更小、启动更快
COPY package*.json ./
RUN npm ci --omit=dev || npm install --omit=dev

COPY server.js relay-core.js ./
COPY public ./public

ENV NODE_ENV=production
ENV PORT=80
EXPOSE 80

# 不写日志文件、不落盘：容器是只读心智，出问题看云托管控制台日志
CMD ["node", "server.js"]
