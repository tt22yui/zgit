/**
 * toast 宿主（`.toast-host`，位于 `.app` 之外，与原型一致）。
 *
 * 每条 toast 自己负责 3.5s 后淡出并从 store 移除；`role=status` + `aria-live` 在宿主上。
 */
import { useEffect, useState, type ReactElement } from 'react';

import { useAppStore, type ToastItem } from '../store';
import { IconInfo, IconOk, IconWarn } from './Icons';

const AUTO_DISMISS_MS = 3500;

function ToastRow({ item }: { item: ToastItem }): ReactElement {
  const dismissToast = useAppStore((state) => state.dismissToast);
  const [leaving, setLeaving] = useState(false);

  useEffect(() => {
    const hide = setTimeout(() => {
      setLeaving(true);
    }, AUTO_DISMISS_MS);
    const remove = setTimeout(() => {
      dismissToast(item.id);
    }, AUTO_DISMISS_MS + 200);
    return () => {
      clearTimeout(hide);
      clearTimeout(remove);
    };
  }, [dismissToast, item.id]);

  const icon =
    item.kind === 'ok' ? <IconOk /> : item.kind === 'warn' || item.kind === 'error' ? <IconWarn /> : <IconInfo />;

  return (
    <div className={`toast ${item.kind === 'error' ? 'warn' : item.kind} ${leaving ? 'out' : ''}`}>
      {icon}
      <span>{item.title}</span>
      {item.sub === undefined || item.sub === '' ? null : <span className="sub">{item.sub}</span>}
    </div>
  );
}

export function ToastHost(): ReactElement {
  const toasts = useAppStore((state) => state.toasts);
  return (
    <div className="toast-host" aria-live="polite">
      {toasts.map((item) => (
        <ToastRow key={item.id} item={item} />
      ))}
    </div>
  );
}
