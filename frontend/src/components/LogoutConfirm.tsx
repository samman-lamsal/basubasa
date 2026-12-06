import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { LogOut } from 'lucide-react';
import { useAuth } from '../auth/AuthContext';
import { Dialog } from './ui';
import { t } from '../i18n';

/** "Log out of Basubasa?" confirmation (Cancel / Log out). Logging out here signs out every tab of this browser. */
export function LogoutConfirm({ onClose }: { onClose: () => void }) {
  const { logout } = useAuth();
  const nav = useNavigate();
  const [busy, setBusy] = useState(false);
  const go = async () => { setBusy(true); try { await logout(); } finally { onClose(); nav('/login'); } };
  return (
    <Dialog title={t("Log out of Basubasa?")} onClose={onClose}>
      <div className="stack" style={{ gap: 14 }}>
        <p className="small muted" style={{ margin: 0 }}>{t("You'll be signed out on this browser, in every tab. You can log back in any time.")}</p>
        <div className="row" style={{ gap: 8, justifyContent: 'flex-end' }}>
          <button className="btn ghost" onClick={onClose} autoFocus>{t("Cancel")}</button>
          <button className="btn primary" disabled={busy} onClick={go}><LogOut size={16} />{busy ? t("Logging out…") : t("Log out")}</button>
        </div>
      </div>
    </Dialog>
  );
}
