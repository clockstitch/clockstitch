import { app, Notification } from 'electron';
import { ApprovalAlert } from '../approval-alert';
import { checkAlertPermission } from './alerts';
import { mac, type Context } from './context';
import { showMain } from './windows';

// Requests never take the focus. The user opens them from the notification,
// the Dock or taskbar, or by returning to the window.
export function watchApprovals(ctx: Context) {
  ctx.approvals = new ApprovalAlert({
    focused: () => !ctx.main.isDestroyed() && ctx.main.isFocused(),
    open() {
      if (!ctx.quitting) showMain(ctx);
    },
    reveal() {
      if (ctx.quitting || ctx.main.isDestroyed()) return;
      if (ctx.main.isMinimized()) ctx.main.restore();
      ctx.main.showInactive();
    },
    attention(on) {
      if (!mac) {
        if (!ctx.main.isDestroyed()) ctx.main.flashFrame(on);
        return;
      }
      if (on) app.dock?.bounce('informational');
      app.dock?.setBadge(on ? '1' : '');
    },
    notify(title, body) {
      try {
        if (!Notification.isSupported()) return;
        const notice = new Notification({ title, body });
        const handle = {
          onClick: (listener: () => void) => void notice.on('click', listener),
          onFailed: (listener: () => void) => void notice.on('failed', listener),
          close: () => notice.close(),
        };
        notice.show();
        return handle;
      } catch {
        return;
      }
    },
    permission: checkAlertPermission,
  });
  ctx.main.on('focus', () => ctx.approvals.seen());
}
