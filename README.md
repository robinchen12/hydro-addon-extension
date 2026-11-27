# 扩展管理

> extension 1.0.0 · HydroOJ 插件

扩展管理：用户管理、修改用户/用户名、文件管理、消息管理、批量设置用户权限、批量私信。归属地走线上接口、零运行期依赖，不依赖 `@hydrooj/geoip`（已二次开发）

## 演示视频

> [观看中文配音介绍视频](https://github.com/robinchen12/hydro-addon-extension/releases/tag/video)（1280×720，约 1 分钟）

## 功能

- 用户管理、修改用户/用户名、文件管理、消息管理、批量设置用户权限、批量私信
- 归属地走线上接口、零运行期依赖，不依赖 `@hydrooj/geoip`（已二次开发）

## 路由

`/manage/users`、`/manage/files`、`/manage/messages`、`/manage/unamechange`、`/user/:uid/edit`、`/domain/import`、`/domain/bulk_message`

## 安装

```bash
# 1. 放进 Hydro 的 addons 目录
git clone https://github.com/robinchen12/hydro-addon-extension.git /root/.hydro/addons/extension

# 2. 登记到 /root/.hydro/addon.json 的 addons 数组
#    形如 "/root/.hydro/addons/extension"

# 3. 重启
pm2 restart hydrooj
```

## 配置

安装后在「控制面板 → 系统设置」中搜索 `extension` 对应的配置项。部分插件需要先安装同站点的其他插件（如宠物/课程依赖硬币系统），请按「功能」一节说明准备。

## 兼容

- HydroOJ 5.x Community
- Node.js 18+

## License

MIT，详见 [LICENSE](./LICENSE)

## 致谢

本项目基于 HydroOJ 社区扩展插件 二次开发，原作品版权归原作者所有。
