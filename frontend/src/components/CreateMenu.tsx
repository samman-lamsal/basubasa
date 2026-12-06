import { useEffect, useRef } from 'react';
import { Clapperboard, PenLine, X } from 'lucide-react';
import { t } from '../i18n';

/** Create chooser. Only creation types the backend actually supports are actionable:
 *  - Post: POST /api/posts (works on the reviewed staging stack).
 *  - Reel: POST /api/reels/upload exists, but video publishing is held by the media release gates
 *    (RELEASE_APPROVED_IN_SOURCE=false; media-safety storage not enabled), so it is shown as unavailable, never clickable.
 *  Stories are not offered: their routes are unmounted while the Stories flag is off. */
export function CreateMenu({ onPost, onClose }: { onPost: () => void; onClose: () => void }) {
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    first.current?.focus();
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k); document.body.style.overflow = 'hidden';
    return () => { window.removeEventListener('keydown', k); document.body.style.overflow = ''; };
  }, [onClose]);
  return (
    <div className="backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <div className="sheet" role="dialog" aria-modal="true" aria-label={t("Create")}>
        <div className="sheet-grab" aria-hidden />
        <div className="row between" style={{ marginBottom: 10 }}>
          <h2 className="h2" style={{ fontSize: 18 }}>{t("Create")}</h2>
          <button className="icon-btn" onClick={onClose} aria-label={t("Close")}><X size={18} /></button>
        </div>
        <div className="create-options">
          <button ref={first} className="create-option" onClick={onPost}>
            <span className="create-icon"><PenLine size={20} /></span>
            <span className="create-text"><b>{t("Post")}</b><small>{t("Share a thought or moment")}</small></span>
          </button>
          <div className="create-option disabled" aria-disabled="true" role="note">
            <span className="create-icon"><Clapperboard size={20} /></span>
            <span className="create-text"><b>{t("Reel")} <span className="chip" style={{ height: 20, fontSize: 10.5, marginLeft: 6 }}>{t("Not yet available")}</span></b>
              <small>{t("Video uploads open after their safety review is approved.")}</small></span>
          </div>
        </div>
      </div>
    </div>
  );
}
