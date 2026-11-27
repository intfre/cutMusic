# 微信音频剪辑

从微信聊天选择音频，也可以点「选视频」从微信聊天或手机相册导入带 AAC 音轨的 MP4、MOV 和录屏。小程序先在手机上提取视频的音频，再剪掉开头或结尾、试听并导出。选择云端转码时只上传音频文件。

选文件时读取时长，试听直接播放原音频的保留区间。试听进度可以拖动，并同时显示剪辑后的进度和对应的原音频位置。两个剪辑输入框都支持三位小数，例如 `12.345` 秒。

「转换为 MP3 格式」默认勾选。已有 MP3 在本地按音频帧剪辑。WAV 和 M4A 勾选后可选择本地或云端转码，弹窗显示估算时间。取消勾选可在本地保留 PCM/浮点 WAV 或常见 AAC M4A 的原格式，M4A 按 AAC 帧对齐。

时长上限为 60 分钟，100 MB 大小限制适用于音频及从视频提取的音轨。「重新编辑」会把已选音频的剪辑秒数和试听位置归零。

## 本地运行

用有该小程序开发权限的微信账号登录开发者工具，并导入项目根目录。`project.config.json` 已配置该小程序的 AppID。要验证真实聊天选文件和转发，可在开发者工具生成手机预览码，扫码后从文件传输助手选择一首音频，剪辑并把成品发回聊天。

## 微信云端转码

小程序使用 `wx.cloud` 将原音频传到当前云环境。云函数写入任务记录，通过微信延时调用处理 FFmpeg 转码。上传并提交任务后可以退出小程序，回到页面会继续查询。成品保留一小时，转码后清理原文件。

部署到与小程序关联的云开发环境时，在 `miniprogram/config.js` 设置环境 ID，创建文档集合 `audio_transcode_jobs`，并部署 `cloudfunctions/audioTranscode`。部署时选用云端安装依赖，函数执行超时设为 60 秒。编辑器的云函数上传命令只更新代码，超时在云开发控制台配置。

本地 MP3 编码使用 [@breezystack/lamejs 1.2.7](https://www.npmjs.com/package/@breezystack/lamejs/v/1.2.7)，许可证为 LGPL-3.0。编码库单独放在 `miniprogram/vendor/lamejs.js`，保留了包内的 LAME 许可说明。[上游源码](https://github.com/shijinyu/lamejs)

本地 M4A 剪辑使用 [MP4Box.js 0.5.4](https://github.com/gpac/mp4box.js) 读取 AAC 帧索引，使用 [mp4-muxer 5.2.2](https://github.com/Vanilagy/mp4-muxer) 写入 M4A。两个库的许可证随代码放在 `miniprogram/vendor/`。
