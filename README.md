# 拾阶

一间可自己部署的单用户学习室。在手机上做一道题、听一段英语，回到电脑上继续笔记和复习。网页支持安装到桌面，另附 Android 客户端源码。

<p align="center"><img src="docs/today.png" width="29%" alt="学习首页"> <img src="docs/java.png" width="29%" alt="Java 并发练习"> <img src="docs/english.png" width="29%" alt="英语逐句听读"></p>

| 想学什么 | 怎么练 |
| --- | --- |
| 日常英语 | 28 天短文、逐句播放、对话和复述。跟读录音留在设备上 |
| 大学英语四级 | 28 天阅读、听力、选词、写作和翻译，保留首答和错题解析 |
| Java、深度学习、AI 工程 | 30 节精读课、90 道换题练习、90 张回忆卡 |
| AI 进阶 | 8 周共 48 项任务，配有讲义、实验、参考资料和周笔记 |

## 在本机启动

需要 Python 3.10 以上和 Node.js 24。建议在独立的 Python 虚拟环境中执行。所有课程、资料和合成语音随仓库提供。

```sh
python -m pip install -r requirements.txt
python build.py
python tools/check_dist.py
node tools/set-password.mjs
node server.mjs dist
```

打开 <http://127.0.0.1:3000/>。首次设置时密码只在终端显示一次，请妥善保存。也可以在运行设置工具前提供 `SHIJIE_PASSWORD` 环境变量。重新运行会重置登录密码。

## 数据与部署

- 登录哈希位于 `auth.json`，进度和会话保存在 `state/`。请在服务停止后备份这些文件，避免把它们放入公开目录。所有登录设备共用一份进度。
- 默认只监听本机。可配置 `HOST`、`PORT`、`DATA_DIR`，以及子路径 `BASE_PATH`。在手机上使用时，建议以 HTTPS 反向代理到本机服务，保留 Host 并传递协议。只发布构建目录会失去认证和同步功能。
- 首次登录需要联网。离线学习前先加载课程并下载听力包。共用设备上请在退出后清理站点数据。
- 修改 `lessons/` 或 `docs/` 后重新构建。英语文本须与 `audio/` 的对应语音索引一致，构建时会核对。

## 回归测试

```sh
npm ci
npm test
```

浏览器测试在 Windows 上使用 Chrome 或 Edge 和临时登录凭据，覆盖课程切换、断网恢复、英语听读、间隔练习与同步。调度算法使用 [ts-fsrs](vendor/fsrs.js)，许可声明保留在文件头。

## Android

在 Windows 上准备 PowerShell 7、JDK 21、SDK Platform 35 和 Build Tools 36.0.0，设置 `JAVA_HOME` 和 `ANDROID_HOME`。调试时启动本地服务并通过 USB 连接设备。

```powershell
adb reverse tcp:18791 tcp:3000
pwsh -File android/build.ps1 -DebugBuild
```

正式构建需设置 `SHIJIE_ORIGIN` 为自己的 HTTPS 站点源（例如 `https://study.example.org`，末尾不加斜线），站点挂载在 `/study/`，再运行 `pwsh -File android/build.ps1`。妥善保管 `android/.signing/`，其中包含签名材料。
