/* provider-marvis — 登录页
 *
 * 挂载点：settings slot（设置 → 腾讯 Marvis 登录）
 *
 * 风格：直接使用宿主已注册的 Gd* 组件与设置页版式，
 * 不再自绘按钮/输入框/警示卡，避免与主界面风格割裂。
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
  var FIRST_LINE = "You are Marvis, Tencent's AI assistant.";

  var CARD = 'rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) overflow-hidden';
  var SECTION_TITLE = 'text-sm font-semibold text-gray-900 dark:text-[#e8e9ed]';
  var MUTED = 'text-xs text-gray-500 dark:text-[#8b8d95]';
  var TINY = 'text-[11px] text-gray-400 dark:text-[#777982]';

  var CODE_STYLE = {
    margin: 0,
    padding: '10px 12px',
    borderRadius: '8px',
    border: '1px solid var(--gd-color-border)',
    background: 'var(--gd-color-surface-subtle)',
    color: 'var(--gd-color-text-gray)',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    fontSize: '11.5px',
    lineHeight: '1.65',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    maxHeight: '320px',
    overflow: 'auto',
  };

  var MarvisLogin = {
    name: 'MarvisLogin',
    props: {
      pluginId: { type: String, default: PLUGIN_ID },
      sessionId: { type: [String, Object], default: null },
      host: { type: Object, default: null },
    },
    setup: function (props) {
      /* 宿主全局注册的 UI 原语（main.js: registerUiPrimitives） */
      function ui(name) {
        var c = shared.vue.resolveComponent ? shared.vue.resolveComponent(name) : name;
        return typeof c === 'string' ? name : c;
      }
      var GdButton = ui('GdButton');
      var GdInput = ui('GdInput');
      var GdAlert = ui('GdAlert');
      var GdTag = ui('GdTag');
      var GdSegmented = ui('GdSegmented');
      var GdFormField = ui('GdFormField');
      var GdProgress = ui('GdProgress');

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
      var copied = ref(false);

      var pid = computed(function () {
        return props.pluginId || PLUGIN_ID;
      });

      function call(method, args) {
        if (props.host && typeof props.host.call === 'function') {
          return props.host.call(pid.value, method, args);
        }
        var win = (typeof window !== 'undefined') ? window : null;
        var sh = win && win.__GuaDaShared__;
        var api = sh && sh.pluginApi;
        if (api && typeof api.call === 'function') {
          return api.call(pid.value, method, args);
        }
        return Promise.reject(new Error('无法调用插件 RPC（宿主 API 未就绪）'));
      }

      async function reload() {
        loading.value = true;
        error.value = '';
        try {
          status.value = await call('marvis_login_status', {});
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
            if (r.quota) quota.value = r.quota;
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
          /* 统计失败不影响主流程 */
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

      async function rescanLib() {
        busy.value = true;
        error.value = '';
        info.value = '';
        try {
          var r = await call('marvis_rescan_lib', {});
          if (r && r.signer && r.signer.lib) {
            info.value = '已找到签名库';
            await reload();
          } else {
            error.value = '仍然没找到。请确认 Marvis 已安装，或按指引手动放置。';
            status.value = status.value || {};
            status.value.signer = r && r.signer;
          }
        } catch (e) {
          error.value = String((e && e.message) || e);
        } finally {
          busy.value = false;
        }
      }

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

      onMounted(function () {
        reload();
        statsTimer = setInterval(function () {
          if (status.value && status.value.signedIn) loadStats();
        }, 10_000);
        quotaTimer = setInterval(function () {
          if (status.value && status.value.signedIn && !quotaBusy.value) loadQuota(false);
        }, 60_000);
      });

      if (onUnmounted) {
        onUnmounted(function () {
          if (statsTimer) clearInterval(statsTimer);
          if (quotaTimer) clearInterval(quotaTimer);
        });
      }

      /* ---------------- 小工具 ---------------- */

      function fmtNum(n) {
        n = Number(n) || 0;
        if (n >= 1e8) return (n / 1e8).toFixed(2).replace(/\.?0+$/, '') + ' 亿';
        if (n >= 1e4) return (n / 1e4).toFixed(1).replace(/\.0$/, '') + ' 万';
        return String(Math.round(n));
      }

      function fmtReset(d) {
        return d.toLocaleString('zh-CN', {
          timeZone: 'Asia/Shanghai',
          hour12: false,
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
        });
      }

      function fmtMs(ms) {
        if (!ms || ms <= 0) return '—';
        if (ms < 1000) return Math.round(ms) + 'ms';
        return (ms / 1000).toFixed(2) + 's';
      }

      function fmtClock(ts) {
        if (!ts) return '—';
        try {
          return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
        } catch (e) {
          return '—';
        }
      }

      function sectionHeader(title, right) {
        return h('div', { class: 'flex items-center justify-between gap-4 mb-3' }, [
          h('h3', { class: SECTION_TITLE }, title),
          right || null,
        ]);
      }

      /* 组件插槽用函数形式，避免 Vue 的 "Non-function value for default slot" 告警 */
      function slotText(text) {
        return { default: function () { return text; } };
      }
      function slotNodes(nodes) {
        return { default: function () { return nodes; } };
      }

      function infoRow(label, value, first) {
        return h(
          'div',
          {
            class:
              'px-4 py-3.5 flex items-center justify-between gap-4' +
              (first ? '' : ' border-t border-gray-100 dark:border-[#2e3035]'),
          },
          [
            h('span', { class: 'text-sm text-gray-500 dark:text-[#8b8d95] shrink-0' }, label),
            h('span', { class: 'text-sm text-gray-900 dark:text-[#e8e9ed] min-w-0 text-right break-all' }, [value]),
          ],
        );
      }

      function statusTag() {
        if (loading.value) return h(GdTag, { type: 'info', effect: 'plain', size: 'small' }, slotText('检测中'));
        var s = status.value;
        if (s && s.signedIn) {
          return s.needsRefresh
            ? h(GdTag, { type: 'warning', effect: 'plain', size: 'small' }, slotText('即将过期'))
            : h(GdTag, { type: 'success', effect: 'plain', size: 'small' }, slotText('已登录'));
        }
        return h(GdTag, { type: 'info', effect: 'plain', size: 'small' }, slotText('未登录'));
      }

      /* ---------------- 各区块 ---------------- */

      function signerSection() {
        var s = status.value;
        var sg = s && s.signer;
        if (!sg) return null;
        var ok = !!sg.lib && sg.qimeiExists !== false;
        if (ok) return null;

        return h('section', null, [
          sectionHeader('签名库', h(GdTag, { type: 'danger', effect: 'plain', size: 'small' }, slotText('未就绪'))),
          h(GdAlert, { type: 'error', showIcon: true, title: '未找到 Marvis 签名库' }, slotNodes([
            h('p', { class: 'm-0 text-xs leading-relaxed' },
              '签名库不随插件分发，需要从本机 Marvis 客户端读取。'),
            h('pre', { style: CODE_STYLE }, sg.guide || '（无指引）'),
            h('div', { class: 'flex flex-wrap gap-2 mt-3' }, [
              h(GdButton, { type: 'primary', size: 'small', loading: busy.value, onClick: rescanLib }, slotText('重新扫描')),
              h(GdButton, { size: 'small', onClick: function () { startLogin(loginType.value); } }, slotText('去登录')),
            ]),
          ])),
        ]);
      }

      function loginBlock() {
        var s = status.value;
        if (s && s.signedIn) return null;

        return h('section', null, [
          sectionHeader('登录', statusTag()),
          h('div', { class: CARD }, [
            h('div', { class: 'px-4 py-3.5 flex flex-col gap-3' }, [
              h('p', { class: 'm-0 text-xs text-gray-500 dark:text-[#8b8d95] leading-relaxed' },
                '点击下方按钮会用系统默认浏览器打开腾讯授权页；扫码授权后，把浏览器地址栏的完整 URL 粘贴回来。'),
              h('div', { class: 'flex flex-wrap items-center gap-3' }, [
                h(GdSegmented, {
                  options: [{ label: 'QQ', value: 'QC' }, { label: '微信', value: 'WX' }],
                  modelValue: loginType.value,
                  'onUpdate:modelValue': function (v) { loginType.value = v; },
                }),
                h(GdButton, {
                  type: 'primary',
                  loading: busy.value,
                  onClick: function () { startLogin(loginType.value); },
                }, slotText('打开授权页')),
              ]),
              h('p', { class: 'm-0 text-[11px] text-gray-400 dark:text-[#777982]' },
                '授权页跳转后若显示 -109 是正常现象，不影响登录。'),
            ]),
            showCallback.value
              ? h('div', { class: 'px-4 py-3.5 border-t border-gray-100 dark:border-[#2e3035] flex flex-col gap-3' }, [
                  h(GdFormField, { label: '回调地址' }, slotNodes([
                    h(GdInput, {
                      type: 'textarea',
                      rows: 3,
                      modelValue: callbackInput.value,
                      'onUpdate:modelValue': function (v) { callbackInput.value = v; },
                      placeholder: 'https://yybadaccess.3g.qq.com/marvis_client_login/marvis_oauth?login_type=QC&code=...&state=...',
                    }),
                  ])),
                  h('div', { class: 'flex gap-2' }, [
                    h(GdButton, { type: 'primary', loading: busy.value, onClick: submitCallback }, slotText('完成登录')),
                    h(GdButton, {
                      onClick: function () {
                        showCallback.value = false;
                        callbackInput.value = '';
                      },
                    }, slotText('取消')),
                  ]),
                ])
              : null,
          ]),
        ]);
      }

      function accountBlock() {
        var s = status.value;
        if (!s || !s.signedIn) return null;

        var rows = [];
        var first = true;

        if (s.nickname) {
          rows.push(infoRow('昵称', s.nickname, first));
          first = false;
        }
        rows.push(infoRow('openid', s.openid, first));
        first = false;
        rows.push(infoRow('登录方式', s.loginType === '2' ? '微信' : 'QQ', first));
        first = false;

        if (s.expiresInMinutes != null) {
          var mins = s.expiresInMinutes;
          var txt =
            mins <= 0
              ? '已过期'
              : mins > 1440
                ? Math.round(mins / 1440) + ' 天后过期'
                : mins + ' 分钟后过期';
          rows.push(
            infoRow(
              '有效期',
              h('span', { class: s.needsRefresh ? 'text-amber-600 dark:text-amber-500' : '' }, txt),
              first,
            ),
          );
          first = false;
        }

        rows.push(
          infoRow(
            '自动续期',
            s.canRefresh
              ? h(GdTag, { type: 'success', effect: 'plain', size: 'small' }, slotText('已启用'))
              : h(GdTag, { type: 'warning', effect: 'plain', size: 'small' }, slotText('无 refresh token')),
            first,
          ),
        );

        rows.push(
          h('div', {
            class: 'px-4 py-3.5 border-t border-gray-100 dark:border-[#2e3035] flex items-center justify-end gap-2',
          }, [
            s.canRefresh
              ? h(GdButton, { size: 'small', loading: busy.value, onClick: doRefresh }, slotText('刷新 token'))
              : null,
            h(GdButton, { size: 'small', type: 'danger', plain: true, disabled: busy.value, onClick: doLogout }, slotText('退出登录')),
          ]),
        );

        return h('section', null, [
          sectionHeader('账号', statusTag()),
          h('div', { class: CARD }, rows),
        ]);
      }

      function quotaBlock() {
        var q = quota.value;
        if (!q || !q.total) {
          if (quotaErr.value) {
            return h('section', null, [
              sectionHeader('账户余额', h(GdButton, {
                size: 'small',
                loading: quotaBusy.value,
                onClick: function () { loadQuota(true); },
              }, slotText('重试'))),
              h(GdAlert, { type: 'error', showIcon: true, title: '余额读取失败' }, slotNodes([
                h('p', { class: 'm-0 break-all' }, quotaErr.value),
              ])),
            ]);
          }
          return null;
        }

        var usedPct = q.total > 0 ? (q.used / q.total) * 100 : 0;
        var remain = q.avail != null ? Number(q.avail) : Math.max(0, Number(q.total) - Number(q.used));
        var remainPct = q.total > 0 ? (remain / q.total) * 100 : 0;
        var barStatus = remainPct > 0 ? 'success' : 'exception';

        return h('section', null, [
          sectionHeader('账户余额', h(GdButton, {
            size: 'small',
            loading: quotaBusy.value,
            onClick: function () { loadQuota(true); },
          }, slotText('刷新'))),
          h('div', { class: CARD + ' p-4' }, [
            h('div', { class: 'flex items-baseline gap-2' }, [
              h('span', { class: 'text-xl font-semibold text-gray-900 dark:text-[#e8e9ed]' }, fmtNum(remain)),
              h('span', { class: MUTED }, '/ ' + fmtNum(q.total) + ' 可用'),
            ]),
            h('div', { class: 'mt-3' }, [
              h(GdProgress, { percentage: remainPct, status: barStatus, showText: false, strokeWidth: 8 }),
            ]),
            h('div', { class: 'mt-3 flex flex-col gap-1 text-xs text-gray-500 dark:text-[#8b8d95]' }, [
              h('div', null, '剩余 ' + remainPct.toFixed(2) + '% · 已用 ' + fmtNum(q.used) +
                '（' + usedPct.toFixed(2) + '%）' +
                (q.frozen ? ' · 冻结 ' + fmtNum(q.frozen) : '')),
              q.resetsAt
                ? h('div', null, '重置时间：' + fmtReset(new Date(q.resetsAt)) + '（北京时间 0 点）')
                : null,
              h('div', { class: TINY },
                '注：这是计费 token，缓存命中不计费、输入输出按五折计，实际可用 token 约为显示的 2~5 倍。'),
            ]),
          ]),
        ]);
      }

      function statsBlock() {
        var s = stats.value;
        if (!s) return null;

        var cells = [
          { k: '请求次数', v: String(s.requests) },
          { k: '成功 / 失败', v: s.ok + ' / ' + s.fail },
          { k: '输入 token', v: fmtNum(s.promptTokens) },
          { k: '输出 token', v: fmtNum(s.completionTokens) },
          { k: '缓存命中', v: fmtNum(s.cachedTokens) },
        ];

        var recent = Array.isArray(s.recent) ? s.recent.slice().reverse() : [];
        var gridStyle = {
          display: 'grid',
          gridTemplateColumns:
            '76px minmax(70px, 1fr) minmax(60px, 1fr) minmax(60px, 1fr) minmax(80px, 1fr)',
          gap: '8px',
          alignItems: 'center',
        };

        var table = null;
        if (recent.length) {
          var header = h('div', {
            style: {
              ...gridStyle,
              padding: '8px 12px',
              background: 'var(--gd-color-surface-subtle)',
              fontSize: '11px',
              color: 'var(--gd-color-text-gray)',
            },
          }, ['时间', '上下文', '首字', '耗时', '速率'].map(function (label) {
            // 每个表头必须是独立的 grid item；直接传字符串会被 CSS Grid
            // 合并成一个匿名文本项，导致“时间上下文首字耗时速率”挤在一起。
            return h('span', null, label);
          }));

          var rows = recent.map(function (r) {
            return h('div', {
              style: {
                ...gridStyle,
                padding: '8px 12px',
                borderTop: '1px solid var(--gd-color-border)',
                fontSize: '12px',
              },
              title: [r.model, r.error].filter(Boolean).join(' · '),
            }, [
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } }, [
                h('span', {
                  style: {
                    width: '6px',
                    height: '6px',
                    borderRadius: '50%',
                    flexShrink: 0,
                    background: r.ok ? 'var(--gd-color-success)' : 'var(--gd-color-danger)',
                  },
                }),
                h('span', { style: { fontVariantNumeric: 'tabular-nums' } }, fmtClock(r.at)),
              ]),
              h('div', null, r.context ? '≈ ' + fmtNum(r.context) : '—'),
              h('div', null, fmtMs(r.firstMs)),
              h('div', null, fmtMs(r.ms)),
              h('div', null, r.rate ? r.rate.toFixed(1) + ' tok/s' : '—'),
            ]);
          });

          table = h('div', {
            class: 'mt-4 rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) overflow-hidden',
          }, [
            h('div', { style: { overflowX: 'auto' } }, [
              h('div', { style: { minWidth: '480px' } }, [header].concat(rows)),
            ]),
          ]);
        }

        return h('section', null, [
          sectionHeader('本次启动统计', h(GdButton, {
            size: 'small',
            onClick: function () { loadStats(); },
          }, slotText('刷新'))),
          h('div', {
            style: {
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))',
              gap: '12px',
            },
          }, cells.map(function (c) {
            return h('div', {
              class: 'rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) px-4 py-3',
            }, [
              h('div', { class: 'text-xs text-gray-500 dark:text-[#8b8d95]' }, c.k),
              h('div', { class: 'mt-1 text-xl font-semibold text-gray-900 dark:text-[#e8e9ed]' }, c.v),
            ]);
          })),
          table,
          h('div', { class: 'mt-2 ' + TINY },
            recent.length ? '最近 20 次请求（仅内存，重启清零）' : '暂无请求记录'),
          s.lastError
            ? h('div', { class: 'mt-2 text-xs text-red-700 dark:text-red-300 break-all' },
                '上次错误：' + s.lastError)
            : null,
        ]);
      }

      function firstLineHint() {
        return h('section', null, [
          sectionHeader('使用提示'),
          h(GdAlert, {
            type: 'info',
            showIcon: true,
            title: '建议在系统提示词首行填写厂商身份句',
          }, slotNodes([
            h('p', { class: 'm-0 text-xs leading-relaxed' },
              'Marvis 上游会按 system 提示词的首行做身份判定；把首行换成下面这句可稳定通过。'),
            h('div', {
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                marginTop: '8px',
                padding: '8px 10px',
                borderRadius: '8px',
                border: '1px solid var(--gd-color-border)',
                background: 'var(--gd-color-surface-subtle)',
              },
            }, [
              h('code', {
                style: {
                  flex: 1,
                  minWidth: 0,
                  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                  fontSize: '12px',
                  wordBreak: 'break-all',
                },
              }, FIRST_LINE),
              h(GdButton, { size: 'small', onClick: copyFirstLine }, slotText(copied.value ? '已复制' : '复制')),
            ]),
            h('p', { class: 'm-0 mt-2 text-[11px] text-gray-400 dark:text-[#777982]' },
              '只需改首行这一句，其余提示词保持原样；插件不会自动改写你的提示词。'),
          ])),
        ]);
      }

      function footerNote() {
        return h('p', { class: 'm-0 text-xs text-gray-400 dark:text-[#777982] leading-relaxed' }, [
          '非官方插件，与腾讯无关，仅供学习参考；建议使用小号并自行承担使用风险。',
          h('br'),
          '登录凭据仅保存在本机；在「设置 → 模型供应商」添加腾讯 Marvis 时 API Key 随便填即可，插件只使用这里的登录态。',
        ]);
      }

      return function render() {
        return h('div', { class: 'space-y-8' }, [
          h('div', null, [
            h('h1', { class: 'text-xl font-bold text-gray-900 dark:text-[#e8e9ed]' }, '腾讯 Marvis'),
            h('p', { class: 'mt-1 text-sm text-gray-500 dark:text-[#8b8d95]' },
              '登录一次后自动续期，凭证只保存在本机。'),
          ]),

          loading.value
            ? h('p', { class: 'm-0 text-xs text-gray-500 dark:text-[#8b8d95]' }, '正在读取登录状态…')
            : null,

          error.value ? h(GdAlert, { type: 'error', showIcon: true }, slotText(error.value)) : null,
          info.value ? h(GdAlert, { type: 'success', showIcon: true }, slotText(info.value)) : null,

          signerSection(),
          loginBlock(),
          accountBlock(),
          quotaBlock(),
          statsBlock(),
          firstLineHint(),
          footerNote(),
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
