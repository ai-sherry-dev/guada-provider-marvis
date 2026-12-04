/* provider-marvis — 登录页
 *
 * 挂载点：
 *   main                     → 左导航「腾讯 Marvis」全页
 *   settings.provider.marvis → 供应商设置里的区块（若宿主支持）
 *
 * 用户流程：
 *   1. 点「QQ 登录」/「微信登录」
 *   2. 插件后端用系统浏览器打开腾讯授权页
 *   3. 用户扫码，浏览器跳到 yybadaccess.3g.qq.com（页面可能显示 -109，正常）
 *   4. 用户复制地址栏 URL，粘贴到输入框
 *   5. 点「完成登录」，插件换取 token 并自动保存
 *   6. 状态变为「已登录」，之后所有对话请求自动带凭据
 *
 * ⚠ 页面显示 -109 是预期行为：浏览器访问回调地址时不带 Ual-Access-Guid，
 *   服务端参数检查失败即返回 -109，但 code 未被消费，插件随后可正常换取。
 */
(function () {
  'use strict';

  var shared = window.__GuaDaShared__;
  if (!shared || !shared.vue) {
    console.error('[provider-marvis] __GuaDaShared__.vue is missing');
    return;
  }

  var h = shared.vue.h;
  var ref = shared.vue.ref;
  var computed = shared.vue.computed;
  var onMounted = shared.vue.onMounted;
  var onUnmounted = shared.vue.onUnmounted || shared.vue.onBeforeUnmount;

  var PLUGIN_ID = 'provider-marvis';

  var S = {
    /* 设置页外层容器已有 p-4 + max-w-220，这里不再加 padding，只留间距 */
    root: {
      fontSize: '13px', lineHeight: '1.6',
      color: 'var(--gd-color-text)', display: 'flex', flexDirection: 'column',
      gap: '14px', width: '100%',
    },
    title: { fontSize: '17px', fontWeight: 600, margin: 0 },
    desc: { margin: 0, opacity: 0.75, fontSize: '12.5px' },
    card: {
      border: '1px solid var(--gd-color-border, rgba(127,127,127,.25))',
      borderRadius: '10px', padding: '14px 16px', display: 'flex',
      flexDirection: 'column', gap: '10px',
    },
    label: { fontWeight: 600, fontSize: '13px' },
    row: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' },
    col: { display: 'flex', flexDirection: 'column', gap: '6px' },
    btn: {
      padding: '6px 14px', borderRadius: '8px',
      border: '1px solid var(--gd-color-border, rgba(127,127,127,.35))',
      background: 'var(--gd-color-secondary-surface, transparent)',
      color: 'inherit', cursor: 'pointer', fontSize: '13px',
    },
    btnPrimary: {
      padding: '6px 14px', borderRadius: '8px', border: '1px solid transparent',
      background: 'var(--gd-color-primary, #2563eb)', color: '#fff',
      cursor: 'pointer', fontSize: '13px',
    },
    btnDanger: {
      padding: '6px 14px', borderRadius: '8px',
      border: '1px solid var(--gd-color-danger, #dc2626)',
      background: 'transparent', color: 'var(--gd-color-danger, #dc2626)',
      cursor: 'pointer', fontSize: '13px',
    },
    input: {
      width: '100%', padding: '7px 10px', borderRadius: '8px',
      border: '1px solid var(--gd-color-border, rgba(127,127,127,.35))',
      background: 'var(--gd-color-secondary-surface, transparent)',
      color: 'inherit', fontFamily: 'inherit', fontSize: '12.5px',
      boxSizing: 'border-box',
    },
    textarea: {
      width: '100%', minHeight: '68px', padding: '7px 10px', borderRadius: '8px',
      border: '1px solid var(--gd-color-border, rgba(127,127,127,.35))',
      background: 'var(--gd-color-secondary-surface, transparent)',
      color: 'inherit', fontFamily: 'inherit', fontSize: '12.5px',
      resize: 'vertical', boxSizing: 'border-box',
    },
    ok: { color: '#16a34a', fontWeight: 600 },
    warn: { color: '#d97706' },
    err: { color: 'var(--gd-color-danger, #dc2626)' },
    muted: { opacity: 0.62, fontSize: '12px' },
    dot: { width: '8px', height: '8px', borderRadius: '50%', display: 'inline-block' },
    badge: {
      display: 'inline-flex', alignItems: 'center', gap: '6px',
      padding: '3px 10px', borderRadius: '20px', fontSize: '12px',
      background: 'var(--gd-color-surface-subtle, rgba(127,127,127,.12))',
    },
    /* 小号按钮：卡片右上角的「刷新」用，不抢视觉 */
    btnSm: {
      padding: '3px 10px', borderRadius: '7px', fontSize: '11.5px',
      border: '1px solid var(--gd-color-border, rgba(127,127,127,.35))',
      background: 'transparent', color: 'inherit', cursor: 'pointer',
      marginLeft: 'auto',
    },
  };

  var MarvisLogin = {
    name: 'MarvisLogin',
    props: {
      pluginId: { type: String, default: PLUGIN_ID },
      sessionId: { type: [String, Object], default: null },
      host: { type: Object, default: null },
    },
    setup: function (props) {
      var status = ref(null);
      var loading = ref(true);
      var busy = ref(false);
      var error = ref('');
      var info = ref('');
      var callbackInput = ref('');
      var loginType = ref('QC');
      var showCallback = ref(false);
      var quota = ref(null);
      var quotaErr = ref('');
      var quotaBusy = ref(false);
      var stats = ref(null);
      var statsTimer = null;
      var quotaTimer = null;

      var pid = computed(function () {
        return props.pluginId || PLUGIN_ID;
      });

      function call(method, args) {
        /* 首选宿主注入的 host（main / conversation.side.panel 等容器型 slot 会有） */
        if (props.host && typeof props.host.call === 'function') {
          return props.host.call(pid.value, method, args);
        }
        /*
         * 设置页的 slot 只传 props、不注入 host（见 SystemSettings.vue），
         * 所以这里回落到全局共享的 apiService —— 它上面的 call() 就是
         * POST /plugins/:id/rpc/:method，与 host.call 等价。
         *
         * 诊断：把实际拿到的对象形状带进报错，避免盲猜。
         */
        var win = (typeof window !== 'undefined') ? window : null;
        var sh = win && win.__GuaDaShared__;
        var api = sh && sh.pluginApi;
        if (api && typeof api.call === 'function') {
          return api.call(pid.value, method, args);
        }
        var diag = [
          'window=' + (!!win),
          '__GuaDaShared__=' + (!!sh),
          'pluginApi=' + (!!api),
          'pluginApi.call=' + (api && typeof api.call),
          'pluginId=' + pid.value,
        ].join(', ');
        return Promise.reject(new Error('无法调用插件 RPC（' + diag + '）'));
      }

      async function reload() {
        loading.value = true;
        error.value = '';
        try {
          status.value = await call('marvis_login_status', {});
          /* 已登录才拉余额和统计 */
          if (status.value && status.value.signedIn) {
            loadQuota(false);
            loadStats();
          }
        } catch (e) {
          error.value = String((e && e.message) || e);
        } finally {
          loading.value = false;
        }
      }

      async function loadQuota(fresh) {
        quotaBusy.value = true;
        quotaErr.value = '';
        try {
          var r = await call('marvis_quota', { fresh: !!fresh });
          if (r && r.ok && r.quota) {
            quota.value = r.quota;
          } else if (r && r.error) {
            quotaErr.value = r.error;
            if (r.quota) quota.value = r.quota; /* 有旧值就继续显示 */
          }
        } catch (e) {
          quotaErr.value = String((e && e.message) || e);
        } finally {
          quotaBusy.value = false;
        }
      }

      async function loadStats() {
        try {
          var r = await call('marvis_stats', {});
          if (r && r.ok) stats.value = r.stats;
        } catch (e) {
          /* 统计失败不影响主流程，静默 */
        }
      }

      async function startLogin(type) {
        busy.value = true;
        error.value = '';
        info.value = '';
        loginType.value = type;
        try {
          var r = await call('marvis_login_start', { loginType: type, openBrowser: true });
          showCallback.value = true;
          info.value = r.opened
            ? '已用系统浏览器打开授权页，请扫码。完成后再回来粘贴地址。'
            : '请手动打开下面的授权地址完成扫码：' + r.url;
        } catch (e) {
          error.value = String((e && e.message) || e);
        } finally {
          busy.value = false;
        }
      }

      async function submitCallback() {
        var raw = String(callbackInput.value || '').trim();
        if (!raw) {
          error.value = '请先把浏览器地址栏的完整 URL 粘贴进来';
          return;
        }
        busy.value = true;
        error.value = '';
        info.value = '';
        try {
          var r = await call('marvis_login_submit', { callbackUrl: raw });
          info.value = '登录成功' + (r.info && r.info.nickname ? '：' + r.info.nickname : '');
          callbackInput.value = '';
          showCallback.value = false;
          await reload();
        } catch (e) {
          error.value = String((e && e.message) || e);
        } finally {
          busy.value = false;
        }
      }

      async function doRefresh() {
        busy.value = true;
        error.value = '';
        info.value = '';
        try {
          await call('marvis_refresh', {});
          info.value = 'token 已续期';
          await reload();
        } catch (e) {
          error.value = String((e && e.message) || e);
        } finally {
          busy.value = false;
        }
      }

      async function doLogout() {
        busy.value = true;
        error.value = '';
        info.value = '';
        try {
          await call('marvis_logout', {});
          info.value = '已退出登录';
          showCallback.value = false;
          await reload();
        } catch (e) {
          error.value = String((e && e.message) || e);
        } finally {
          busy.value = false;
        }
      }

      onMounted(function () {
        reload();
        /* 统计每 10s 自刷（只读内存，不打上游）；余额靠 30s 缓存，实际 60s 打一次上游 */
        statsTimer = setInterval(function () {
          if (status.value && status.value.signedIn) {
            loadStats();
          }
        }, 10_000);
        quotaTimer = setInterval(function () {
          if (status.value && status.value.signedIn && !quotaBusy.value) {
            loadQuota(false);
          }
        }, 60_000);
      });

      if (onUnmounted) {
        onUnmounted(function () {
          if (statsTimer) clearInterval(statsTimer);
          if (quotaTimer) clearInterval(quotaTimer);
        });
      }

      function statusBadge() {
        if (loading.value) {
          return h('span', { style: S.badge }, [
            h('span', { style: [S.dot, { background: '#9ca3af' }] }),
            '检测中…',
          ]);
        }
        var s = status.value;
        if (s && s.signedIn) {
          var color = '#16a34a';
          var text = '已登录';
          if (s.needsRefresh) {
            color = '#d97706';
            text = '即将过期';
          }
          return h('span', { style: S.badge }, [
            h('span', { style: [S.dot, { background: color }] }),
            text,
          ]);
        }
        return h('span', { style: S.badge }, [
          h('span', { style: [S.dot, { background: '#9ca3af' }] }),
          '未登录',
        ]);
      }

      function accountBlock() {
        var s = status.value;
        if (!s || !s.signedIn) return null;

        var rows = [];
        if (s.nickname) rows.push(h('div', null, [h('b', null, '昵称：'), s.nickname]));
        rows.push(h('div', null, [h('b', null, 'openid：'), s.openid]));
        rows.push(
          h('div', null, [
            h('b', null, '登录方式：'),
            s.loginType === '2' ? '微信' : 'QQ',
          ]),
        );
        if (s.expiresInMinutes != null) {
          var mins = s.expiresInMinutes;
          var txt =
            mins <= 0
              ? '已过期'
              : mins > 1440
                ? Math.round(mins / 1440) + ' 天后过期'
                : mins + ' 分钟后过期';
          rows.push(
            h('div', null, [
              h('b', null, '有效期：'),
              h('span', { style: s.needsRefresh ? S.warn : null }, txt),
            ]),
          );
        }
        rows.push(
          h('div', null, [
            h('b', null, '自动续期：'),
            s.canRefresh
              ? h('span', { style: S.ok }, '已启用')
              : h('span', { style: S.warn }, '无 refresh token'),
          ]),
        );

        return h('div', { style: S.card }, [
          h('div', { style: S.row }, [
            h('span', { style: S.label }, '当前账号'),
            statusBadge(),
          ]),
          h('div', { style: S.col }, rows),
          h('div', { style: S.row }, [
            s.canRefresh
              ? h(
                  'button',
                  {
                    style: S.btn,
                    disabled: busy.value,
                    onClick: doRefresh,
                  },
                  '刷新 token',
                )
              : null,
            h(
              'button',
              { style: S.btnDanger, disabled: busy.value, onClick: doLogout },
              '退出登录',
            ),
          ]),
        ]);
      }

      /* 数字格式化：10000000 → 1000万，427052 → 42.7万 */
      function fmtNum(n) {
        n = Number(n) || 0;
        if (n >= 1e8) return (n / 1e8).toFixed(2).replace(/\.?0+$/, '') + ' 亿';
        if (n >= 1e4) return (n / 1e4).toFixed(1).replace(/\.0$/, '') + ' 万';
        return String(Math.round(n));
      }

      /* 相对时间：刚刚 / 3 分钟前 / 2 小时前 */
      function ago(ts) {
        if (!ts) return '—';
        var d = Date.now() - ts;
        if (d < 0) d = 0;
        var s = Math.floor(d / 1000);
        if (s < 10) return '刚刚';
        if (s < 60) return s + ' 秒前';
        var m = Math.floor(s / 60);
        if (m < 60) return m + ' 分钟前';
        var hr = Math.floor(m / 60);
        if (hr < 24) return hr + ' 小时前';
        return Math.floor(hr / 24) + ' 天前';
      }

      /* 余额卡片（令牌钱包） */
      function quotaBlock() {
        var q = quota.value;
        if (!q || !q.total) {
          if (quotaErr.value) {
            return h('div', { style: S.card }, [
              h('div', { style: S.row }, [
                h('span', { style: S.label }, '账户余额'),
                h('button', { style: S.btnSm, disabled: quotaBusy.value, onClick: function () { loadQuota(true); } },
                  quotaBusy.value ? '读取中…' : '重试'),
              ]),
              h('p', { style: { ...S.muted, margin: 0 } }, '读取失败：' + quotaErr.value),
            ]);
          }
          return null;
        }

        var pct = q.total > 0 ? (q.used / q.total) * 100 : 0;
        var barColor = pct > 90 ? '#dc2626' : pct > 70 ? '#d97706' : '#16a34a';
        var resetsAt = q.resetsAt ? new Date(q.resetsAt) : null;

        return h('div', { style: S.card }, [
          h('div', { style: S.row }, [
            h('span', { style: S.label }, '账户余额（计费 token）'),
            h('button', {
              style: S.btnSm,
              disabled: quotaBusy.value,
              onClick: function () { loadQuota(true); },
            }, quotaBusy.value ? '读取中…' : '刷新'),
          ]),

          /* 主数字：剩余额度 */
          h('div', { style: { display: 'flex', alignItems: 'baseline', gap: '8px', marginTop: '4px' } }, [
            h('span', { style: { fontSize: '24px', fontWeight: 700, color: barColor } }, fmtNum(q.avail)),
            h('span', { style: { ...S.muted, fontSize: '12.5px' } }, '/ ' + fmtNum(q.total) + ' 可用'),
          ]),

          /* 进度条 */
          h('div', {
            style: {
              height: '7px', borderRadius: '4px', overflow: 'hidden',
              background: 'var(--gd-color-surface-subtle, rgba(127,127,127,.18))',
              margin: '8px 0 10px',
            },
          }, [
            h('div', {
              style: { width: Math.min(100, pct).toFixed(1) + '%', height: '100%', background: barColor, borderRadius: '4px' },
            }),
          ]),

          h('div', { style: { ...S.muted, display: 'flex', flexDirection: 'column', gap: '3px' } }, [
            h('div', null, '已用 ' + fmtNum(q.used) + '（' + pct.toFixed(2) + '%）' +
              (q.frozen ? ' · 冻结 ' + fmtNum(q.frozen) : '')),
            resetsAt
              ? h('div', null, '重置时间：' + resetsAt.toLocaleString('zh-CN', {
                  timeZone: 'Asia/Shanghai', hour12: false,
                  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
                }) + '（北京时间 0 点）')
              : null,
            h('div', { style: { fontSize: '11.5px', opacity: .85 } },
              '注：这是计费 token，缓存命中不计费、输入输出按五折计，所以实际可用 token 约为显示的 2~5 倍。'),
          ]),
        ]);
      }

      /* 本次启动以来的请求统计（不持久化） */
      function statsBlock() {
        var s = stats.value;
        if (!s) return null;

        var cells = [
          { k: '请求次数', v: String(s.requests) },
          { k: '成功 / 失败', v: s.ok + ' / ' + s.fail },
          { k: '成功率', v: s.successRate == null ? '—' : s.successRate + '%' },
          { k: '在途', v: String(s.inflight) },
          { k: '输入 token', v: fmtNum(s.promptTokens) },
          { k: '输出 token', v: fmtNum(s.completionTokens) },
          { k: '缓存命中', v: fmtNum(s.cachedTokens) },
          { k: '上次耗时', v: s.lastMs ? (s.lastMs / 1000).toFixed(2) + 's' : '—' },
        ];

        return h('div', { style: S.card }, [
          h('div', { style: S.row }, [
            h('span', { style: S.label }, '本次启动统计'),
            h('button', { style: S.btnSm, onClick: function () { loadStats(); } }, '刷新'),
          ]),

          /* 两列网格 */
          h('div', {
            style: {
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(105px, 1fr))',
              gap: '8px',
              marginTop: '4px',
            },
          }, cells.map(function (c) {
            return h('div', {
              style: {
                padding: '8px 10px', borderRadius: '8px',
                background: 'var(--gd-color-surface-subtle, rgba(127,127,127,.09))',
              },
            }, [
              h('div', { style: { fontSize: '11.5px', opacity: .7 } }, c.k),
              h('div', { style: { fontSize: '15px', fontWeight: 600, marginTop: '2px' } }, c.v),
            ]);
          })),

          h('div', { style: { ...S.muted, display: 'flex', flexDirection: 'column', gap: '3px', marginTop: '9px' } }, [
            h('div', null, '上次请求：' + ago(s.lastAt) +
              (s.lastModel ? '（' + s.lastModel + '）' : '')),
            s.lastOkAt ? h('div', null, '上次成功：' + ago(s.lastOkAt)) : null,
            s.lastError
              ? h('div', { style: { color: 'var(--gd-color-danger, #dc2626)', wordBreak: 'break-word' } },
                  '上次错误（' + ago(s.lastErrorAt) + '）：' + s.lastError)
              : null,
            h('div', { style: { fontSize: '11.5px', opacity: .85 } },
              '统计仅保留在内存里，重启 guada 后清零。'),
          ]),
        ]);
      }

      /* 签名库状态：找不到时给出完整手工指引 */
      function signerBlock() {
        var s = status.value;
        var sg = s && s.signer;
        if (!sg) return null;

        var ok = !!sg.lib;
        var srcLabel =
          sg.libSource === 'env'
            ? '环境变量指定'
            : sg.libSource === 'plugin'
              ? '插件目录（手动放置）'
              : sg.libSource === 'marvis-app'
                ? '从本机 Marvis 客户端扫描到'
                : '';

        return h(
          'div',
          {
            style: {
              ...S.card,
              borderColor: ok ? 'rgba(22,163,74,.45)' : 'rgba(220,38,38,.55)',
              borderWidth: ok ? '1px' : '1.5px',
              background: ok ? 'rgba(22,163,74,.045)' : 'rgba(220,38,38,.055)',
            },
          },
          [
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } }, [
              h('span', { style: { fontSize: '15px' } }, ok ? '🔐' : '🧩'),
              h('span', { style: S.label }, '签名库（Beacon SDK）'),
              h('span', {
                style: {
                  ...S.badge,
                  background: ok ? 'rgba(22,163,74,.14)' : 'rgba(220,38,38,.14)',
                },
              }, [
                h('span', { style: [S.dot, { background: ok ? '#16a34a' : '#dc2626' }] }),
                ok ? '已就绪' : '未找到',
              ]),
            ]),

            ok
              ? h('div', { style: { ...S.muted, display: 'flex', flexDirection: 'column', gap: '3px' } }, [
                  h('div', null, '来源：' + srcLabel),
                  h('div', null, '路径：' + sg.lib),
                  sg.framework
                    ? h('div', null, 'Framework：' + sg.framework)
                    : null,
                ])
              : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '9px' } }, [
                  h('p', { style: { margin: 0, fontSize: '12.5px', lineHeight: '1.7', color: 'var(--gd-color-danger, #dc2626)' } },
                    '未找到 Marvis 的签名库。签名库不随插件分发（那是腾讯的私有资产），需要从你本机的 Marvis 客户端取。'),
                  h('pre', {
                    style: {
                      margin: 0, padding: '10px 12px', borderRadius: '8px',
                      background: 'var(--gd-color-surface-subtle, rgba(127,127,127,.1))',
                      fontSize: '11.5px', lineHeight: '1.65', whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word', maxHeight: '320px', overflow: 'auto',
                      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                    },
                  }, sg.guide || '（无指引）'),
                  h('div', { style: S.row }, [
                    h('button', { style: S.btnPrimary, disabled: busy.value, onClick: rescanLib },
                      busy.value ? '扫描中…' : '重新扫描'),
                    h('button', { style: S.btn, onClick: function () { startLogin(loginType.value); } },
                      '去登录（若库已就绪）'),
                  ]),
                ]),
          ],
        );
      }

      async function rescanLib() {
        busy.value = true;
        error.value = '';
        info.value = '';
        try {
          var r = await call('marvis_rescan_lib', {});
          if (r && r.signer && r.signer.lib) {
            info.value = '已找到签名库：' + r.signer.lib;
            await reload();
          } else {
            error.value = '仍然没找到。请确认 Marvis 已安装，或按上面步骤手动放置。';
            status.value = status.value || {};
            status.value.signer = r && r.signer;
          }
        } catch (e) {
          error.value = String((e && e.message) || e);
        } finally {
          busy.value = false;
        }
      }

      function loginBlock() {
        var s = status.value;
        if (s && s.signedIn) return null;

        return h('div', { style: S.card }, [
          h('div', { style: S.row }, [
            h('span', { style: S.label }, '登录 Marvis'),
            statusBadge(),
          ]),
          h(
            'p',
            { style: S.muted },
            '点击下面按钮，会用系统默认浏览器打开腾讯授权页。扫码授权后，把浏览器地址栏的网址复制回来粘贴提交。',
          ),
          h(
            'p',
            { style: S.muted },
            '⚠ 授权页跳转后若显示 -109 报错是正常现象（浏览器不带设备标识），不影响登录。',
          ),
          h('div', { style: S.row }, [
            h(
              'button',
              {
                style: S.btnPrimary,
                disabled: busy.value,
                onClick: function () { startLogin('QC'); },
              },
              busy.value ? '处理中…' : 'QQ 登录',
            ),
            h(
              'button',
              {
                style: S.btn,
                disabled: busy.value,
                onClick: function () { startLogin('WX'); },
              },
              '微信登录',
            ),
          ]),

          showCallback.value
            ? h('div', { style: S.col }, [
                h('span', { style: S.label }, '粘贴回调地址'),
                h('textarea', {
                  style: S.textarea,
                  placeholder:
                    'https://yybadaccess.3g.qq.com/marvis_client_login/marvis_oauth?login_type=QC&code=...&state=...',
                  value: callbackInput.value,
                  onInput: function (e) { callbackInput.value = e.target.value; },
                }),
                h('div', { style: S.row }, [
                  h(
                    'button',
                    {
                      style: S.btnPrimary,
                      disabled: busy.value,
                      onClick: submitCallback,
                    },
                    busy.value ? '换取中…' : '完成登录',
                  ),
                  h(
                    'button',
                    {
                      style: S.btn,
                      disabled: busy.value,
                      onClick: function () {
                        showCallback.value = false;
                        callbackInput.value = '';
                      },
                    },
                    '取消',
                  ),
                ]),
              ])
            : null,
        ]);
      }

      /* 提示句：Marvis 上游会按 system 首行判定放行，这句是实测能过的厂商自身身份句。
         注意是「提示用户去智能体里填」，不是自动改写 —— 插件不碰用户的提示词。 */
      var FIRST_LINE = "You are Marvis, Tencent's AI assistant.";

      var copied = ref(false);

      function copyFirstLine() {
        var done = function () {
          copied.value = true;
          setTimeout(function () { copied.value = false; }, 1800);
        };
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(FIRST_LINE).then(done, function () {});
            return;
          }
        } catch (e) {}
        /* 兜底：老环境用 execCommand */
        try {
          var ta = document.createElement('textarea');
          ta.value = FIRST_LINE;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          document.body.removeChild(ta);
          done();
        } catch (e) {}
      }

      function firstLineHint() {
        return h(
          'div',
          {
            style: {
              ...S.card,
              borderColor: 'var(--gd-color-warning, #d97706)',
              background: 'rgba(217,119,6,.07)',
            },
          },
          [
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
              [
                h('span', { style: { fontSize: '15px' } }, '💡'),
                h('span', { style: { ...S.label, color: 'var(--gd-color-warning, #d97706)' } },
                  '建议：在所使用智能体的提示词首行填这句话'),
              ],
            ),
            h(
              'p',
              { style: { margin: 0, ...S.muted } },
              'Marvis 上游会依据 system 提示词的**首行**做身份判定。首行若是被拉黑的 agent 身份句（如某些第三方客户端的默认首行），请求会被 403 拦截。把首行换成下面这句（厂商自己的身份句）可稳定通过。',
            ),
            h(
              'div',
              {
                style: {
                  display: 'flex', alignItems: 'center', gap: '8px',
                  padding: '9px 12px', borderRadius: '8px',
                  background: 'var(--gd-color-surface-subtle, rgba(127,127,127,.12))',
                  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                  fontSize: '12.5px', wordBreak: 'break-all',
                },
              },
              [
                h('span', { style: { flex: 1 } }, FIRST_LINE),
                h(
                  'button',
                  { style: { ...S.btn, padding: '3px 10px', flexShrink: 0 }, onClick: copyFirstLine },
                  copied.value ? '✓ 已复制' : '复制',
                ),
              ],
            ),
            h(
              'p',
              { style: { margin: 0, ...S.muted } },
              '只需改首行这一句，其余提示词保持原样。插件不会自动改写你的提示词。',
            ),
          ],
        );
      }

      /* 风险声明：非官方、与腾讯无关、封号风险、仅供学习参考 */
      function disclaimerBlock() {
        return h(
          'div',
          {
            style: {
              ...S.card,
              borderColor: 'rgba(220,38,38,.55)',
              borderWidth: '1.5px',
              background: 'rgba(220,38,38,.055)',
            },
          },
          [
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } }, [
              h('span', { style: { fontSize: '16px' } }, '🚫'),
              h(
                'span',
                { style: { ...S.label, color: 'var(--gd-color-danger, #dc2626)' } },
                '风险声明 · 使用前必读',
              ),
            ]),

            h(
              'p',
              {
                style: {
                  margin: 0, fontSize: '13px', lineHeight: '1.75',
                  fontWeight: 600, color: 'var(--gd-color-danger, #dc2626)',
                },
              },
              '⚠️ 使用本插件存在账号被封禁的风险，可能导致账号永久不可用。请务必仅用小号测试，不要在主账号上使用。',
            ),

            h(
              'p',
              { style: { margin: 0, fontSize: '12.5px', lineHeight: '1.75' } },
              [
                h('b', null, '非官方插件。'),
                'Marvis 是腾讯的产品，本插件只是把它自己的模型网关接到 guada 上，',
                h('b', null, '与腾讯无关'),
                '，也未获得腾讯的授权、认可或支持。本项目仅供学习与技术研究参考。',
              ],
            ),

            h(
              'ul',
              { style: { margin: 0, paddingLeft: '18px', fontSize: '12.5px', lineHeight: '1.8', ...S.muted } },
              [
                h('li', null, '仅供学习、研究与技术交流参考，请勿用于任何商业用途或生产环境。'),
                h('li', null, '自动化调用可能违反服务方使用条款，存在账号被限流、冻结或永久封禁的风险，后果由使用者自行承担。'),
                h('li', null, '请优先使用小号/测试号；建议单号低频率使用，避免并发与批量调用。'),
                h('li', null, 'Marvis 随时可能变更协议或风控策略，届时本插件可能失效，作者不承担任何责任。'),
                h('li', null, '登录凭据仅保存在本机，不会上传到任何第三方；但请自行保管好设备与账号。'),
                h('li', null, '使用本插件即表示你已阅读并同意上述声明，并承诺自行遵守 Marvis 及其服务方的使用条款。'),
                h('li', null, '如不同意以上任何一条，请立即停止使用并卸载本插件。'),
              ],
            ),
          ],
        );
      }

      return function render() {
        return h('div', { style: S.root }, [
          h('h1', { style: S.title }, '腾讯 Marvis'),
          h(
            'p',
            { style: S.desc },
            '凭证由本插件自己保管，登录一次后 token 过期会自动续期，无需手动维护。',
          ),
          /* 顶部警示条：封号风险放最显眼的位置 */
          h(
            'div',
            {
              style: {
                display: 'flex', alignItems: 'flex-start', gap: '8px',
                padding: '10px 13px', borderRadius: '9px',
                border: '1.5px solid rgba(220,38,38,.55)',
                background: 'rgba(220,38,38,.07)',
                fontSize: '12.5px', lineHeight: '1.7',
                color: 'var(--gd-color-danger, #dc2626)',
              },
            },
            [
              h('span', { style: { fontSize: '15px', lineHeight: '1.4' } }, '⚠️'),
              h('div', null, [
                h('b', null, '非官方插件 · 与腾讯无关 · 有封号风险 · 仅供学习参考。'),
                h('br'),
                '请务必使用小号测试，不要在主账号上使用；使用后果由本人自行承担。',
              ]),
            ],
          ),
          signerBlock(),
          accountBlock(),
          quotaBlock(),
          statsBlock(),
          loginBlock(),
          firstLineHint(),

          loading.value
            ? h('p', { style: S.muted }, '正在读取登录状态…')
            : null,

          error.value ? h('p', { style: S.err }, '❌ ' + error.value) : null,
          info.value ? h('p', { style: S.ok }, '✅ ' + info.value) : null,

          h('div', { style: S.card }, [
            h('span', { style: S.label }, '说明'),
            h(
              'ul',
              { style: { margin: 0, paddingLeft: '18px', ...S.muted } },
              [
                h('li', null, '登录态保存在本机插件目录，不会上传到任何地方。'),
                h('li', null, 'QQ 登录有效期 30 天，微信约 2 小时，均会在临近过期时自动续期。'),
                h('li', null, '续期失败时本页会显示「即将过期」，重新登录即可。'),
                h('li', { style: { fontWeight: 600 } },
                  '在「设置 → 模型供应商」添加腾讯 Marvis 时，API Key 随便填（如 sk-xxx）—— 插件会完全忽略它，只用这里的登录态。'),
              ],
            ),
          ]),

          disclaimerBlock(),
        ]);
      };
    },
  };

  if (!window.__GuaDaModuleLoader__) {
    console.error('[provider-marvis] __GuaDaModuleLoader__ is missing');
    return;
  }
  window.__GuaDaModuleLoader__.register(PLUGIN_ID + ':MarvisLogin', { default: MarvisLogin });
})();
