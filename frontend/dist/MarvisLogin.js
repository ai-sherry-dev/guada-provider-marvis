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
        } catch (e) {
          error.value = String((e && e.message) || e);
        } finally {
          loading.value = false;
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

      onMounted(reload);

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

      return function render() {
        return h('div', { style: S.root }, [
          h('h1', { style: S.title }, '腾讯 Marvis'),
          h(
            'p',
            { style: S.desc },
            '凭证由本插件自己保管，登录一次后 token 过期会自动续期，无需手动维护。',
          ),
          accountBlock(),
          loginBlock(),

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
