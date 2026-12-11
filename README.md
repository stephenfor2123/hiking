# 深圳爬山看板

深圳十峰爬山看板：实景地形 3D、路线多选串联、背包人物播放、组合日程与报名名单。

- 页面：GitHub Pages 托管 `index.html`
- 数据：Cloudflare Worker + Durable Object（`worker.js`），日程与报名共享保存，名单挂在对应日程下面
- 删除日程 / 取消报名需要创建时浏览器保存的令牌，前端不含任何写权限密钥
