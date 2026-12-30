// Use the former release entries to exercise the adapters on test machines.
export const ADAPTER_SAMPLE_REQUESTS = Object.freeze({
  shipinhao: Object.freeze({
    page: "https://channels.weixin.qq.com/platform/post/list",
    hosts: Object.freeze(["channels.weixin.qq.com"]),
    purpose: "要补视频号作品的播放和互动数据，需要一份数据样本。",
  }),
  bilibili: Object.freeze({
    page: "https://member.bilibili.com/platform/data-up/video",
    latestPost: true,
    hosts: Object.freeze(["member.bilibili.com", "api.bilibili.com"]),
    purpose: "要补 B 站的完播率和涨粉，需要最近一条作品的数据样本。",
  }),
  douyin: Object.freeze({
    page: "https://creator.douyin.com/creator-micro/content/manage",
    hosts: Object.freeze(["creator.douyin.com"]),
    purpose: "要补抖音作品的播放和互动数据，需要一份数据样本。",
  }),
});
