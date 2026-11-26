# LanRoom 服务器部署分支

本分支只保留公网服务器部署所需的文件（Go Hub + 内嵌网页），完整源码、App 与文档见 `main` 分支。

部署地址：https://lanroom.statry.cn

```
浏览器 ──HTTPS/WSS──▶ Nginx :443 ──HTTP──▶ LanRoom 127.0.0.1:8787
```

## 部署步骤

1. DNS：`lanroom.statry.cn` A 记录指向服务器。
2. 在项目目录创建 `.env`（`chmod 600 .env`）：

   ```dotenv
   LANROOM_PUBLIC_URL=https://lanroom.statry.cn
   LANROOM_PIN=<至少 8 位的口令>
   ```

3. 启动 Hub：

   ```bash
   docker compose -f docker-compose.server.yml up -d --build
   ```

4. 证书与 Nginx：

   ```bash
   certbot certonly --nginx -d lanroom.statry.cn
   cp deploy/nginx/lanroom.conf /etc/nginx/sites-available/lanroom.conf
   ln -s /etc/nginx/sites-available/lanroom.conf /etc/nginx/sites-enabled/
   nginx -t && systemctl reload nginx
   ```

5. 验证：

   ```bash
   curl -s https://lanroom.statry.cn/api/info
   # joinUrl 为 https://lanroom.statry.cn，pinRequired 为 true
   ```

## 更新

```bash
git archive 服务器部署 | ssh root@<服务器> 'tar -x -C /root/projects2026/lanroom'
ssh root@<服务器> 'cd /root/projects2026/lanroom && docker compose -f docker-compose.server.yml up -d --build'
```

可选环境变量：`LANROOM_MAX_UPLOAD_MB`（单文件上限）、`LANROOM_RETENTION`（保留时长，如 `24h`，默认 1h）。
