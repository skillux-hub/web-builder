# 商城开通指南（卖家自己注册）

收款、物流和邮件账号由店铺经营者自己注册开通。Builder 平台套餐费与店铺经营账号分开：平台不代收店铺货款；PayPal/Stripe 手续费、Easyship 运费和 Resend 邮件费用由对应卖家账号承担。Managed 用户可联系客服协助配置，但账号和密钥应登记在卖家名下。

## 开通清单

| 项目 | 必需程度 | 说明 |
| --- | --- | --- |
| PayPal 或 Stripe | 收款必需（二选一） | 用卖家自己的商家账号收款 |
| Easyship | 发货推荐 | 运费、面单、轨迹、关税估算、退货面单 |
| Resend | 邮件推荐 | 订单/发货/退款通知与经同意的营销邮件 |
| 自定义域名 | 可选但推荐 | 平台子域名可先测试，正式经营建议绑定自己的域名 |
| 测试订单 | 上线必需 | sandbox/test mode 跑通后再切 live |

能力先实现、账号后开通：PayPal/Stripe/Easyship/Resend 与 Cloudflare 托管生产账号并未预先开通。注册后把凭据填入托管店铺配置或自部署服务器的 `.env` 才启用；未填写时功能 fail-closed 明确报错，不假装收款、买面单或发邮件。不要把 secret/API key 发到聊天、邮件、截图或 Git 仓库。

## PayPal

1. 注册或升级 PayPal 企业/商家账号，完成身份、银行账户和收款币种设置。
2. 在 PayPal Developer Dashboard 先创建 Sandbox App，验收后再用 Live App。
3. 填入环境变量：`PAYPAL_MODE=sandbox|live`、`PAYPAL_CLIENT_ID`、`PAYPAL_CLIENT_SECRET`。
4. 添加 Webhook：`https://你的域名/api/payments/paypal/webhook`，订阅订单批准、capture 完成/拒绝、退款完成等事件；Webhook ID 填入 `PAYPAL_WEBHOOK_ID`。
5. 验收：sandbox 下单 → 后台付款状态 → 发货通知 → 后台退款 → PayPal 后台状态一致；再换 Live 做小额真实订单。

当前状态：真实 PayPal checkout 已实现（Orders 创建/批准/capture + webhook 签名校验，金额与币种核对一致才标记已付款）。未填凭据时结账明确报错，不会假装收款；模拟支付仅在 `DEMO_PAYMENT_MODE=true` 的演示店可用。

## Stripe

1. 注册 Stripe，完成企业/个人资料、银行账户、税务与身份验证。
2. 先用 Test mode，在 Developers → API keys 复制 Publishable/Secret key，填入 `STRIPE_PUBLISHABLE_KEY`、`STRIPE_SECRET_KEY`。
3. 添加 Webhook endpoint：`https://你的域名/api/payments/stripe/webhook`，订阅 checkout/session、payment intent 成功/失败、charge refunded 等事件；Signing secret 填入 `STRIPE_WEBHOOK_SECRET`。
4. 用测试卡跑通下单、失败重试、退款和 webhook 同步；通过后再换 Live keys 做小额真实订单。

当前状态：真实 Stripe Checkout 已实现（Checkout Session + webhook 签名校验，金额与币种核对一致才标记已付款），还需填 `STORE_PUBLIC_URL`（店铺公开地址，用于成功/取消跳转）。未填凭据时结账明确报错。

## Easyship

1. 用卖家资料注册 Easyship，填写发货仓/揽收地址、退货地址、包裹尺寸重量和常用承运商。
2. 充值余额或绑定付款方式，确认目标国家、禁运品与关税/税费处理方式。
3. 创建最小权限 API key（报价、运单/面单、轨迹、退货），填入 `EASYSHIP_API_KEY`。
4. 验收：测试订单报价 → 创建运单/面单 → 买家轨迹查询 → 退货面单。先用测试地址，避免误买真实面单。

Easyship 不退商品货款；商品退款由店铺后台通过 PayPal/Stripe 执行。

## Resend

1. 注册 Resend，创建 API key，填入 `RESEND_API_KEY`；发件地址填入 `RESEND_FROM_EMAIL`。
2. 添加发信域名，按 Resend 给出的值配置 SPF、DKIM，并建议补 DMARC；等待 Verified。
3. 每个店铺设置唯一 `STORE_ID`，用于隔离营销分组；不要多店共用。
4. 交易邮件只发订单/发货/退款通知；营销邮件必须有明确同意和退订入口，且一个店铺退订不影响其他店铺。
5. 验收订单、发货、退款三类测试邮件的到达、发件域名与退订链接。

## 自定义域名 / DNS

1. 先用平台子域名测试；正式投放前在 Builder 工作台「托管发布」绑定自己的域名。
2. 按页面显示值添加 CNAME 与验证记录，不要照抄其他店铺的记录。
3. 等待 DNS 生效与 SSL 签发，状态已验证后再切换广告和支付 webhook。
4. 常见错误：旧 A/AAAA 冲突、CNAME 后缀重复、代理拦截验证、TTL 未过期。

## 安全与上线验收

- 先 sandbox/test mode，后 live；API key 最小权限，泄露或人员变动时立即轮换。
- 域名、支付、物流、邮件账号都登记在卖家名下。
- 上线前检查：商品价格/库存、测试订单、付款状态、订单邮件、运费报价、面单、轨迹、退货、退款、HTTPS、后台管理员密码。

## 从 Shopify / WooCommerce 迁移商品

后台「商品与库存」页底部有 CSV 批量导入：可下载通用模板，也可直接上传 Shopify 或 WooCommerce 导出的商品 CSV。先点「预览校验」看新建/更新/跳过/错误行，确认无误再「确认导入」。导入按 SKU 幂等更新，重复导入同一文件不会重复建商品；文件里没有的商品不会被删除。价格在文件中填小数（如 19.90）；图片只保存 HTTPS 或本地路径链接，不抓取图片文件，旧店图片链接失效时需自行更换。单文件上限 1 MB / 2000 行，大目录请拆分导入。

后台「店铺数据」页提供近 7/30 天订单、收入（只统计已付款/已发货）、退款、客单价、热销商品与低库存提醒，数据来自本店订单与库存。

## 优惠券与税费

- 后台「优惠券与税费」页管理优惠券：百分比或固定金额、最低消费、有效期、使用上限；结账输入代码自动校验，订单保存优惠快照，付款失败或取消会释放使用次数。
- 税费默认**含税价**：商品标价即买家实付，后台按国家/州税率拆出税额记录；也可切换为不含税、结账加税。没有配置税率的国家/州不收税，不猜税率。
- 税务注册门槛按**销售额**判断（销售总额与净额），不是按税额。后台税务汇总按辖区与期间统计销售额、净额与已收税额，可导出 CSV。
- 商家自己负责税务注册、申报与缴纳；平台只提供设置与报表，不代报代缴。Stripe Tax 尚未接入，当前 PayPal 与 Stripe 订单都用后台手动税率。
- 跨境关税与税费分开：DDP 在结账预收进总价，DDU 由买家收货时支付、订单只记录金额。关税估算来自 Easyship 报价。
