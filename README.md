# 荣誉资料库 · Hall of Honours

我想为奖项、证书和那些值得记住的时刻做一个安静的存放处。荣誉资料库把个人档案做成可以检索和整理的收藏册，记录与附件都保存在自己的浏览器里。

## 从这里开始

| 文件或目录 | 内容 |
| --- | --- |
| [启动.cmd](%E5%90%AF%E5%8A%A8.cmd) | Windows 双击启动 |
| [serve.js](serve.js) | 固定本地地址的静态服务 |
| [index.html](index.html) | 应用页面 |
| [file-store.js](file-store.js) | 附件存储 |
| [验收记录.md](%E9%AA%8C%E6%94%B6%E8%AE%B0%E5%BD%95.md) | 功能验收记录 |
| [storage-server.test.js](storage-server.test.js) | 存储与服务回归测试 |
| [GUIDE.md](GUIDE.md) | 详细使用指南与资源清单 |

## 使用方法

安装 Node.js 后双击「启动.cmd」，或运行下面的命令。无需安装 npm 依赖。

```sh
node serve.js
```

始终使用 http://127.0.0.1:5173/ 和同一个浏览器资料夹，避免因换源看不到原来的档案。完整操作与隔离自检方法见 [详细指南](GUIDE.md)。

## 当前状态

首次打开有 8 条虚构示例。记录与附件使用本机浏览器存储，清理站点数据会影响留档。JSON 导出不包含附件原文件，请把原文件另行备份。需要回归检查时可运行 node --test storage-server.test.js；浏览器自检使用独立端口。
