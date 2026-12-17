window.__ModuleLoader__.load({
  id: '@local/account-balance',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const NS = 'account.balance';
    const POLL_INTERVAL_MS = 60_000;

    const en = {
      label: 'Balance',
      bonus: 'Bonus balance',
      unavailable: 'Balance is unavailable right now',
      topUp: 'Open the top-up page',
      costSessionTitle: 'Estimated token cost of this session (including subagents), at DeepSeek public list prices. Actual billing may differ.',
      costWorkspaceTitle: 'Estimated token cost of this workspace (including subagent sessions), at DeepSeek public list prices. Actual billing may differ.',
    };
    const zh = {
      label: '余额',
      bonus: '赠送余额',
      unavailable: '暂时无法读取余额',
      topUp: '打开充值页面',
      costSessionTitle: '本会话估算费用（含子代理会话），按 DeepSeek 公开 API 牌价估算，实际账单为准',
      costWorkspaceTitle: '本工作区估算费用（含子代理会话），按 DeepSeek 公开 API 牌价估算，实际账单为准',
    };

    /** Format one Platform wallet amount as currency text with two fraction digits. */
    function formatCurrency(value, currency, locale) {
      try {
        return new Intl.NumberFormat(locale, {
          style: 'currency',
          currency,
          currencyDisplay: 'narrowSymbol',
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }).format(value);
      } catch {
        return `${value.toFixed(2)} ${currency}`;
      }
    }

    /** Format an estimated CNY cost for the compact sidebar labels. */
    function formatEstimatedCost(value, locale) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
      if (value > 0 && value < 0.005) return '<¥0.01';
      let formatted;
      try {
        formatted = new Intl.NumberFormat(locale, {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }).format(value);
      } catch {
        formatted = value.toFixed(2);
      }
      return `¥${formatted}`;
    }

    const AMOUNT_GRAMMAR = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;

    /**
     * Read a Platform decimal wallet string as exact integer cents.
     * BigInt division avoids the float error that turns 19.99 into 19.98.
     * @returns truncated and half-up-rounded magnitudes, plus whether the value is nonzero.
     */
    function parseAmount(raw) {
      const match = AMOUNT_GRAMMAR.exec(String(raw).trim());
      if (match === null) return null;
      const negative = match[1] === '-';
      const intPart = match[2] ?? '';
      const fractionPart = match[3] ?? '';
      if (intPart === '' && fractionPart === '') return null;
      const exponent = match[4] === undefined ? 0 : Number(match[4]);
      if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 30) return null;
      const digits = (intPart + fractionPart).replace(/^0+/, '');
      if (digits.length > 40) return null;
      const magnitude = BigInt(digits === '' ? '0' : digits);
      const shift = exponent - fractionPart.length + 2;
      if (shift >= 0) {
        const cents = magnitude * 10n ** BigInt(shift);
        return { negative, nonzero: magnitude > 0n, trunc: cents, round: cents };
      }
      const divisor = 10n ** BigInt(-shift);
      const trunc = magnitude / divisor;
      const remainder = magnitude % divisor;
      return {
        negative,
        nonzero: magnitude > 0n,
        trunc,
        round: remainder * 2n >= divisor ? trunc + 1n : trunc,
      };
    }

    /**
     * Format a wallet the way the account page does: positive amounts truncate
     * to cents, negative amounts round (never below one cent of magnitude), and a
     * positive sub-cent amount reads as less than one cent.
     */
    function formatWallet(wallet, locale) {
      const amount = parseAmount(wallet.balance);
      if (amount === null) return null;
      let cents = amount.negative ? amount.round : amount.trunc;
      if (amount.nonzero && cents === 0n) {
        if (!amount.negative) return `<${formatCurrency(0.01, wallet.currency, locale)}`;
        cents = 1n;
      }
      return formatCurrency(
        Number(amount.negative ? -cents : cents) / 100,
        wallet.currency,
        locale,
      );
    }

    function positive(wallet) {
      const amount = parseAmount(wallet.balance);
      return amount !== null && amount.nonzero && !amount.negative;
    }

    /** A whole positive cent or more; a sub-cent remainder should not outrank another wallet. */
    function meaningful(wallet) {
      const amount = parseAmount(wallet.balance);
      return amount !== null && !amount.negative && amount.trunc > 0n;
    }

    function primaryWallet(wallets) {
      if (!Array.isArray(wallets) || wallets.length === 0) return null;
      return wallets.find(wallet => wallet.currency === 'CNY' && meaningful(wallet))
        ?? wallets.find(meaningful)
        ?? wallets.find(wallet => wallet.currency === 'CNY')
        ?? wallets[0];
    }

    function sameWallets(left, right) {
      if (left === right) return true;
      if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
      return left.every((wallet, index) => wallet.currency === right[index].currency
        && wallet.balance === right[index].balance);
    }

    function sameSnapshot(left, right) {
      if (left.status !== right.status) return false;
      if (left.status !== 'ready') return true;
      // The timestamp moves on every successful read, so the tooltip never claims
      // a stale freshness; one re-render per poll is the cost of that honesty.
      return left.updatedAt === right.updatedAt
        && sameWallets(left.wallets, right.wallets)
        && sameWallets(left.bonusWallets, right.bonusWallets);
    }

    /** Account wallet state for the sidebar foot; it never renders account credentials or tokens. */
    function createBalanceStore(ctx) {
      let snapshot = { status: 'loading' };
      const listeners = new Set();
      let inFlight;
      let stopped = false;
      let accountWait;
      // Bumped whenever the account may have changed; a read started under an older
      // epoch is discarded instead of publishing a previous account's balance.
      let epoch = 0;
      let followUp = false;

      // The account page already owns the one account stream, so its sign-in state
      // decides whether a wallet read is worth sending at all.
      const accountUi = ctx.get('accountUi');

      const accountView = () => {
        try {
          return accountUi?.getSnapshot?.()?.view;
        } catch {
          return undefined;
        }
      };

      const publish = next => {
        if (stopped || sameSnapshot(snapshot, next)) return;
        snapshot = next;
        for (const listener of [...listeners]) listener();
      };

      const source = {
        getSnapshot: () => snapshot,
        subscribe(listener) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      };

      const clientMetadata = () => ({
        version: typeof globalThis.__DSH_BOOT__?.release?.version === 'string'
          ? globalThis.__DSH_BOOT__.release.version
          : '0.0.0',
        locale: ctx.locale.getSnapshot().active,
        timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
      });

      const refresh = () => {
        if (stopped) return Promise.resolve();
        if (inFlight !== undefined) {
          // An account change or reconnect arrived mid-read: read once more when it settles.
          followUp = true;
          return inFlight;
        }
        if (accountUi !== undefined) {
          const view = accountView();
          // No account frame yet: the account stream may still be starting, so poll
          // the local snapshot instead of sending a wallet read for a signed-out page.
          if (view === undefined) {
            if (accountWait === undefined) {
              accountWait = window.setTimeout(() => {
                accountWait = undefined;
                refresh();
              }, 1000);
            }
            return Promise.resolve();
          }
          if (view.status === 'signed-out') {
            publish({ status: 'signed-out' });
            return Promise.resolve();
          }
        }
        if (accountWait !== undefined) {
          window.clearTimeout(accountWait);
          accountWait = undefined;
        }
        const generation = epoch;
        const run = (async () => {
          let outcome;
          try {
            outcome = await ctx.remote.account.getBalance(clientMetadata());
          } catch {
            outcome = undefined;
          }
          // A sign-out, sign-in, or reconnect during the read invalidates this answer.
          if (stopped || generation !== epoch) return;
          if (!outcome || !outcome.ok) { publish({ status: 'error' }); return; }
          const value = outcome.value;
          if (value === null || value === undefined) { publish({ status: 'signed-out' }); return; }
          if (value.status !== 'ready') { publish({ status: 'error' }); return; }
          publish({
            status: 'ready',
            wallets: value.value,
            bonusWallets: value.bonusWallets,
            updatedAt: Date.now(),
          });
        })();
        const tracked = run.finally(() => {
          if (inFlight === tracked) inFlight = undefined;
          if (followUp && !stopped) {
            followUp = false;
            refresh();
          }
        });
        inFlight = tracked;
        return tracked;
      };

      const start = () => {
        refresh();
        const timer = window.setInterval(refresh, POLL_INTERVAL_MS);
        return () => {
          stopped = true;
          window.clearInterval(timer);
          if (accountWait !== undefined) {
            window.clearTimeout(accountWait);
            accountWait = undefined;
          }
          listeners.clear();
        };
      };

      /** Follow a sign-in, sign-out, or credential change reported by the account page. */
      const sync = () => {
        if (stopped) return;
        epoch += 1;
        if (accountUi !== undefined && accountView()?.status === 'signed-out') {
          publish({ status: 'signed-out' });
          return;
        }
        refresh();
      };

      return { source, refresh, start, sync };
    }

    const COST_ROUTE = '/plugins/account-balance/costs';
    const COST_WORKSPACE_ATTRIBUTE = 'data-account-balance-workspace-cost';
    const COST_SESSION_ATTRIBUTE = 'data-account-balance-session-cost';

    /**
     * Read and poll the Host's local estimated-cost map. The Host half reads
     * the durable Session logs, so this store only handles browser delivery
     * and the workspace-row decoration (the workspace row has no slot after
     * its title).
     */
    function createCostStore(ctx, t) {
      let snapshot = { status: 'loading', sessions: {}, workspaces: {} };
      const listeners = new Set();
      let stopped = false;
      let inFlight;
      let timer;
      let decorateTimer;
      let observer;

      const source = {
        getSnapshot: () => snapshot,
        subscribe(listener) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      };

      function scheduleWorkspaceDecoration() {
        if (stopped || decorateTimer !== undefined) return;
        decorateTimer = window.setTimeout(() => {
          decorateTimer = undefined;
          if (!stopped) decorateWorkspaceRows();
        }, 50);
      }

      function decorateWorkspaceRows() {
        if (snapshot.status !== 'ready') return;
        const locale = ctx.locale.getSnapshot().active;
        for (const row of document.querySelectorAll('[data-row-key^="workspace:"]')) {
          const workspaceId = row.getAttribute('data-row-key').slice('workspace:'.length);
          const amount = formatEstimatedCost(snapshot.workspaces[workspaceId]?.cost, locale);
          const text = Array.from(row.children).find(child => (
            child.tagName === 'SPAN' && child.querySelector(':scope > span') !== null
          ));
          if (text === undefined) continue;
          let badge = text.querySelector(`:scope > [${COST_WORKSPACE_ATTRIBUTE}]`);
          if (amount === null) {
            if (badge !== null) badge.remove();
            continue;
          }
          // The project title container is a column by default. Like the
          // sibling sync plugin's workspace badge, lay it out as one row so
          // the estimate reads directly after the title.
          if (text.style.flexDirection !== 'row') {
            text.style.flexDirection = 'row';
            text.style.alignItems = 'center';
            text.style.gap = '4px';
          }
          if (badge === null) {
            if (text.firstElementChild === null) continue;
            badge = document.createElement('span');
            badge.setAttribute(COST_WORKSPACE_ATTRIBUTE, '');
            badge.className = 'dsh-account-balance dsh-account-balance-cost';
            badge.style.cssText = [
              'flex:none',
              'margin-left:auto',
              'font-size:10px',
              'line-height:16px',
              'white-space:nowrap',
              'font-variant-numeric:tabular-nums',
              'font-feature-settings:"tnum"',
              'color:var(--dsw-alias-label-tertiary)',
              'pointer-events:none',
            ].join(';');
          }
          // Keep the cost at the far right of the workspace title row, after
          // any sibling badge (such as the session-sync cloud) that may have
          // been appended there. `margin-left:auto` aligns all workspaces' costs
          // to the same right edge.
          if (text.lastElementChild !== badge) text.appendChild(badge);
          if (badge.textContent !== amount) badge.textContent = amount;
          const label = `${amount} · ${t('costWorkspaceTitle')}`;
          if (badge.title !== label) badge.title = label;
          if (badge.getAttribute('aria-label') !== label) badge.setAttribute('aria-label', label);
        }
      }

      async function refresh() {
        if (stopped) return;
        if (inFlight !== undefined) {
          await inFlight;
          return;
        }
        inFlight = (async () => {
          try {
            // The route is behind the Host's default live-Peer authentication,
            // so an already-open page can poll it without a page-injected token.
            const response = await fetch(COST_ROUTE, {
              method: 'GET',
              credentials: 'same-origin',
              cache: 'no-store',
            });
            if (!response.ok) return;
            const data = await response.json();
            if (stopped || data === null || typeof data !== 'object') return;
            const sessions = data.sessions !== null && typeof data.sessions === 'object' ? data.sessions : {};
            const workspaces = data.workspaces !== null && typeof data.workspaces === 'object' ? data.workspaces : {};
            const fingerprint = JSON.stringify([sessions, workspaces]);
            if (snapshot.status === 'ready' && snapshot.fingerprint === fingerprint) return;
            snapshot = { status: 'ready', sessions, workspaces, fingerprint };
            for (const listener of [...listeners]) listener();
            scheduleWorkspaceDecoration();
          } catch {
            // Keep the previous good snapshot; the next poll retries.
          }
        })();
        try {
          await inFlight;
        } finally {
          inFlight = undefined;
        }
      }

      function start() {
        if (stopped) return () => {};
        const root = document.body ?? document.documentElement;
        if (root !== null) {
          observer = new MutationObserver(scheduleWorkspaceDecoration);
          observer.observe(root, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['data-row-key'],
          });
        }
        const offLocale = typeof ctx.locale.subscribe === 'function'
          ? ctx.locale.subscribe(scheduleWorkspaceDecoration)
          : undefined;
        const refreshWhenVisible = () => {
          if (document.visibilityState === 'visible') void refresh();
        };
        window.addEventListener('focus', refreshWhenVisible);
        document.addEventListener('visibilitychange', refreshWhenVisible);
        void refresh();
        timer = window.setInterval(refreshWhenVisible, 5000);
        scheduleWorkspaceDecoration();
        return () => {
          stopped = true;
          if (timer !== undefined) window.clearInterval(timer);
          if (decorateTimer !== undefined) window.clearTimeout(decorateTimer);
          observer?.disconnect();
          offLocale?.();
          window.removeEventListener('focus', refreshWhenVisible);
          document.removeEventListener('visibilitychange', refreshWhenVisible);
          for (const badge of document.querySelectorAll(`[${COST_WORKSPACE_ATTRIBUTE}]`)) badge.remove();
          listeners.clear();
        };
      }

      return { source, refresh, start };
    }

    function SessionCostBadge({ sessionId, useCost, t, currentLocale }) {
      const snapshot = useCost(value => value);
      if (snapshot.status !== 'ready') return null;
      const entry = snapshot.sessions[sessionId];
      const amount = formatEstimatedCost(entry?.cost, currentLocale());
      if (amount === null) return null;
      const label = `${amount} · ${t('costSessionTitle')}`;
      return h('span', {
        className: 'dsh-account-balance dsh-account-balance-cost',
        [COST_SESSION_ATTRIBUTE]: '',
        title: label,
        'aria-label': label,
        style: {
          order: -1,
          flex: 'none',
          display: 'inline-flex',
          alignItems: 'center',
          whiteSpace: 'nowrap',
          fontSize: '10px',
          lineHeight: '16px',
          color: 'var(--dsw-alias-label-tertiary)',
          fontVariantNumeric: 'tabular-nums',
          fontFeatureSettings: '"tnum"',
          pointerEvents: 'none',
        },
      }, amount);
    }

    const IDLE_STATE_SOURCE = {
      getSnapshot: () => undefined,
      subscribe: () => () => {},
    };

    /**
     * Whether the shell shows a Desktop update chip beside the account button.
     * The presentation comes from the same preload bridge the settings shell reads;
     * browsers and idle Desktops never report one, and a failed read counts as shown
     * because the shell then renders its retry chip.
     */
    function createUpdateOccupancySource() {
      let snapshot = { occupied: false };
      const listeners = new Set();
      const publish = occupied => {
        if (occupied === snapshot.occupied) return;
        snapshot = { occupied };
        for (const listener of [...listeners]) listener();
      };
      const carrier = globalThis.dshDesktop;
      const bridge = carrier?.protocolVersion === 1 ? carrier.updates : undefined;
      let unsubscribe;
      if (bridge !== undefined) {
        const evaluate = presentation => publish(presentation !== undefined && presentation !== null
          && (presentation.configurationError !== undefined || presentation.phase !== 'idle'));
        try {
          unsubscribe = bridge.subscribe?.(evaluate);
        } catch {
          publish(true);
        }
        try {
          Promise.resolve(bridge.status?.()).then(evaluate, () => publish(true));
        } catch {
          publish(true);
        }
      }
      return {
        source: {
          getSnapshot: () => snapshot,
          subscribe(listener) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
          },
        },
        dispose() {
          listeners.clear();
          try {
            unsubscribe?.();
          } catch {
            // A disposed bridge is already detached.
          }
        },
      };
    }

    // The account row belongs to the official account plugin and exposes no inline
    // seat, so the balance is placed on that row from the footer-action row that sits
    // directly above it. The wrapper reserves no height and pins to the bottom of the
    // footer row, so its top edge is the account row's top edge; the pill then moves
    // down half of the 44px signed-in row and hugs the right edge.
    const wrapperStyle = {
      boxSizing: 'border-box',
      position: 'relative',
      flex: 'none',
      width: '100%',
      height: 0,
      alignSelf: 'flex-end',
    };

    const pillLayout = {
      display: 'flex',
      alignItems: 'baseline',
      gap: '6px',
      fontSize: '12px',
      lineHeight: '16px',
      color: 'var(--dsw-alias-label-secondary)',
      whiteSpace: 'nowrap',
      userSelect: 'none',
      WebkitUserSelect: 'none',
    };

    const pillStyle = {
      ...pillLayout,
      position: 'absolute',
      // The settings trigger row adds a 4px top margin; its 44px account row then
      // centres this 16px line at 4 + 22 = 26px from the wrapper's top edge.
      top: '18px',
      right: '12px',
      zIndex: 1,
      // Without a top-up target the account button owns this row: pass clicks through.
      pointerEvents: 'none',
    };

    const pillButtonStyle = {
      ...pillStyle,
      margin: 0,
      padding: 0,
      border: 0,
      background: 'transparent',
      color: 'var(--dsw-alias-label-secondary)',
      fontFamily: 'inherit',
      textAlign: 'left',
      appearance: 'none',
      cursor: 'pointer',
      pointerEvents: 'auto',
    };

    const labelStyle = {
      whiteSpace: 'nowrap',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
    };

    const amountStyle = {
      color: 'var(--dsw-alias-label-primary)',
      fontWeight: 500,
      fontVariantNumeric: 'tabular-nums',
      fontFeatureSettings: '"tnum"',
      whiteSpace: 'nowrap',
    };

    // When the right end of the account row holds the Desktop update chip or the
    // connection dot, the balance shrinks to a caption directly below that control
    // instead of taking a line of its own. The account row puts a 28px chip centred
    // in 44px after a 4px top margin, so the chip ends 40px below the wrapper's top
    // edge; the 10px caption starts there and ends at 52px, inside the row's 4px
    // bottom margin. It takes no layout height and does not take clicks while small.
    const compactStyle = {
      position: 'absolute',
      top: '40px',
      right: '12px',
      zIndex: 1,
      display: 'flex',
      alignItems: 'baseline',
      gap: '4px',
      fontSize: '10px',
      lineHeight: '12px',
      color: 'var(--dsw-alias-label-secondary)',
      whiteSpace: 'nowrap',
      pointerEvents: 'none',
      userSelect: 'none',
      WebkitUserSelect: 'none',
    };

    // A component-local stylesheet keeps the hover and focus affordance of the
    // clickable amount without importing host primitives.
    const HOVER_STYLE = '.dsh-account-balance:hover .dsh-account-balance-amount,'
      + '.dsh-account-balance:focus-visible .dsh-account-balance-amount'
      + '{text-decoration:underline;text-underline-offset:2px}';

    // Only a failed read needs a spoken reason; the visible row already names itself.
    const srOnlyStyle = {
      position: 'absolute',
      width: '1px',
      height: '1px',
      overflow: 'hidden',
      clip: 'rect(0 0 0 0)',
      whiteSpace: 'nowrap',
    };

    /**
     * Balance shown at the right end of the account row, beside the account name.
     * Clicking it opens the Platform top-up page; the account menu still owns sign-in,
     * sign-out, and the rest of the row. The 56px rail hides it. When the row's right
     * end holds the update chip or the connection dot, the balance shrinks to a small
     * caption below that control: no extra row, and not clickable while small.
     */
    function BalanceRow({ wide, t, useBalance, useUpdateOccupied, useConnectionState, currentLocale, canTopUp, openTopUp }) {
      const state = useBalance(value => value);
      const updateOccupied = useUpdateOccupied(value => value.occupied);
      const connection = useConnectionState(value => value);
      if (!wide) return null;
      if (state.status === 'loading' || state.status === 'signed-out') return null;

      const occupied = updateOccupied
        || connection === 'connecting'
        || connection === 'disconnected';

      let label = t('label');
      let amount = '—';
      let failed = state.status !== 'ready';
      if (!failed) {
        const locale = currentLocale();
        const wallets = Array.isArray(state.wallets) ? state.wallets : [];
        const bonusWallets = Array.isArray(state.bonusWallets) ? state.bonusWallets : [];
        const primary = primaryWallet(wallets);
        const bonus = bonusWallets.find(positive) ?? null;
        amount = primary === null ? null : formatWallet(primary, locale);
        // A wallet list without a recharge balance is not a failure: show bonus credit
        // under its own label instead of the dash that marks a failed read.
        if (amount === null && bonus !== null) {
          label = t('bonus');
          amount = formatWallet(bonus, locale);
        }
        if (amount === null) return null;
        failed = false;
      }

      const content = [
        h('span', { key: 'label', style: labelStyle }, label),
        h('span', { key: 'amount', style: amountStyle, className: 'dsh-account-balance-amount' }, amount),
      ];
      if (failed) content.push(h('span', { key: 'reason', style: srOnlyStyle }, t('unavailable')));

      const interactive = !failed && canTopUp();
      const heading = `${label} ${amount}`;
      const button = style => h('button', {
        type: 'button',
        className: 'dsh-account-balance',
        style,
        title: `${heading} · ${t('topUp')}`,
        'aria-label': `${heading}, ${t('topUp')}`,
        onClick: () => { openTopUp(); },
      }, content);

      if (occupied) {
        // Small caption under the update chip or connection dot: no extra row and,
        // as requested for the reduced size, no click target.
        return h('div', { style: wrapperStyle }, h('div', { style: compactStyle }, content));
      }
      return h('div', { style: wrapperStyle },
        interactive ? h('style', { key: 'hover' }, HOVER_STYLE) : null,
        interactive ? button(pillButtonStyle) : h('div', { style: pillStyle }, content));
    }

    const inject = ['slots', 'locale', 'remote', 'remote.account', 'remoteAccess', 'accountUi'];

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'account-balance: dictionaries');
      const t = ctx.locale.bind(NS);

      ctx.remoteAccess.whenAccess('account/watch', () => {
        const store = createBalanceStore(ctx);
        const stop = store.start();
        const costStore = createCostStore(ctx, t);
        const stopCost = costStore.start();
        const refreshWhenVisible = () => {
          if (document.visibilityState === 'visible') store.refresh();
        };
        const offReset = ctx.on('connection/reset', () => store.sync());
        const offAccount = ctx.on('account-ui/change', () => store.sync());
        document.addEventListener('visibilitychange', refreshWhenVisible);
        window.addEventListener('focus', refreshWhenVisible);
        const updateOccupancy = createUpdateOccupancySource();
        // The connection dot sits in the same row as the update chip; without the
        // service the balance simply keeps its inline place.
        const connectionState = ctx.get('connection')?.state ?? IDLE_STATE_SOURCE;
        // The Platform top-up page is an ordinary https link in the account view.
        // Desktop turns window.open into the system browser; Web opens a new tab.
        const accountUi = ctx.get('accountUi');
        const topUpUrl = () => {
          try {
            const url = accountUi?.getSnapshot?.()?.view?.links?.topUpUrl;
            return typeof url === 'string' ? url : undefined;
          } catch {
            return undefined;
          }
        };
        const canTopUp = () => {
          const url = topUpUrl();
          if (url === undefined) return false;
          try {
            return new URL(url).protocol === 'https:';
          } catch {
            return false;
          }
        };
        const openTopUp = () => {
          const url = topUpUrl();
          if (url === undefined) return;
          try {
            const parsed = new URL(url);
            if (parsed.protocol !== 'https:') return;
            window.open(parsed.href, '_blank', 'noopener,noreferrer');
          } catch {
            // A malformed destination leaves the balance inert.
          }
        };
        const slot = ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action',
          id: 'account-balance',
          order: 100,
          locale: NS,
          inject: () => ({
            hooks: {
              balance: store.source,
              updateOccupied: updateOccupancy.source,
              connectionState,
            },
            currentLocale: () => ctx.locale.getSnapshot().active,
            canTopUp,
            openTopUp,
          }),
        }, BalanceRow));
        const costSlot = ctx.slots.inject('sidebar.session.row.trailing', () => ctx.slots.register({
          name: 'sidebar.session.row.trailing',
          id: 'account-balance-cost',
          order: 20,
          locale: NS,
          inject: () => ({
            hooks: { cost: costStore.source },
            currentLocale: () => ctx.locale.getSnapshot().active,
          }),
        }, SessionCostBadge));
        return () => {
          slot();
          costSlot();
          offReset();
          offAccount();
          updateOccupancy.dispose();
          document.removeEventListener('visibilitychange', refreshWhenVisible);
          window.removeEventListener('focus', refreshWhenVisible);
          stopCost();
          stop();
        };
      });
    }

    return { inject, apply };
  },
});
