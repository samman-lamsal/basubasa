import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as RPointerEvent } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ZoomIn, ZoomOut } from 'lucide-react';
import { media, profiles } from '../api/endpoints';
import { useAuth } from '../auth/AuthContext';
import { Dialog, ErrorNote } from './ui';
import { t } from '../i18n';

// Profile photo: choose a file, crop it to a circle (drag to move, slider to zoom), upload. The square result is made in
// the browser (canvas), then the server re-encodes it and runs the automatic safety checks; a clear picture goes live in
// a few minutes (SQL 99), anything flagged waits for a person. Normal accounts only (the server refuses anonymous ones).
const VIEW = 280;   // crop window on screen (px)
const OUT = 512;    // uploaded square (px)

/** Hidden file input + state. Render `picker` once, call `open()` from any button or avatar. */
export function useProfilePhotoPicker() {
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const picker = (
    <input ref={input} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={e => {
      const f = e.target.files?.[0]; e.target.value = '';
      if (!f) return;
      if (!/^image\/(jpeg|png|webp)$/.test(f.type)) { setNote(t("Please choose a JPG, PNG or WebP image.")); return; }
      if (f.size > 25 * 1024 * 1024) { setNote(t("That image is too large (over 25 MB).")); return; }
      setNote(null); setFile(f);
    }} />
  );
  return { open: () => input.current?.click(), picker, file, close: () => setFile(null), note, setNote };
}

type Pos = { x: number; y: number };

export function CropDialog({ file, onClose, onDone }: { file: File; onClose: () => void; onDone: (msg: string) => void }) {
  const qc = useQueryClient();
  const { refresh } = useAuth();
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [zoom, setZoom] = useState(1);
  const [pos, setPos] = useState<Pos>({ x: 0, y: 0 });
  const drag = useRef<{ x: number; y: number; p: Pos } | null>(null);

  useEffect(() => {
    const url = URL.createObjectURL(file); const i = new Image();
    i.onload = () => setImg(i); i.src = url;
    return () => URL.revokeObjectURL(url);
  }, [file]);

  // Base scale makes the shorter side fill the window; zoom multiplies it. Position = image top-left inside the window.
  const size = (z: number) => img ? { w: img.naturalWidth * (VIEW / Math.min(img.naturalWidth, img.naturalHeight)) * z,
                                      h: img.naturalHeight * (VIEW / Math.min(img.naturalWidth, img.naturalHeight)) * z } : { w: 0, h: 0 };
  const { w, h } = size(zoom);
  const clamp = (p: Pos, z = zoom): Pos => { const s = size(z); return { x: Math.min(0, Math.max(VIEW - s.w, p.x)), y: Math.min(0, Math.max(VIEW - s.h, p.y)) }; };
  useEffect(() => { if (img) { const s = size(1); setZoom(1); setPos({ x: (VIEW - s.w) / 2, y: (VIEW - s.h) / 2 }); } }, [img]); // eslint-disable-line react-hooks/exhaustive-deps

  const changeZoom = (z: number) => {   // zoom around the window centre
    const r = z / zoom, c = VIEW / 2;
    setPos(clamp({ x: c - (c - pos.x) * r, y: c - (c - pos.y) * r }, z)); setZoom(z);
  };
  const down = (e: RPointerEvent<HTMLDivElement>) => { e.currentTarget.setPointerCapture(e.pointerId); drag.current = { x: e.clientX, y: e.clientY, p: pos }; };
  const move = (e: RPointerEvent<HTMLDivElement>) => { const d = drag.current; if (d) setPos(clamp({ x: d.p.x + e.clientX - d.x, y: d.p.y + e.clientY - d.y })); };
  const up = () => { drag.current = null; };
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    const m: Record<string, Pos> = { ArrowLeft: { x: 10, y: 0 }, ArrowRight: { x: -10, y: 0 }, ArrowUp: { x: 0, y: 10 }, ArrowDown: { x: 0, y: -10 } };
    const d = m[e.key]; if (!d) return; e.preventDefault(); setPos(clamp({ x: pos.x + d.x, y: pos.y + d.y }));
  };

  const save = useMutation({
    mutationFn: async () => {
      if (!img) throw new Error('Image not loaded');
      const c = document.createElement('canvas'); c.width = OUT; c.height = OUT;
      const ctx = c.getContext('2d'); if (!ctx) throw new Error('Canvas unavailable');
      const s = OUT / VIEW; ctx.imageSmoothingQuality = 'high';
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, OUT, OUT);
      ctx.drawImage(img, pos.x * s, pos.y * s, w * s, h * s);
      const blob = await new Promise<Blob | null>(r => c.toBlob(r, 'image/jpeg', 0.92));
      if (!blob) throw new Error(t("Could not prepare the image"));
      const m = (await media.avatar(new File([blob], 'profile.jpg', { type: 'image/jpeg' }))).media;
      await profiles.updateMe({ avatarMediaId: m.id });
    },
    onSuccess: async () => {
      qc.invalidateQueries({ queryKey: ['profile'] });
      try { await refresh(); } catch { /* the account reloads on the next visit */ }
      onDone(t("Saved. Your new photo usually appears within a few minutes, once the automatic safety checks pass."));
      onClose();
    },
  });

  return (
    <Dialog title={t("Choose profile picture")} onClose={onClose}>
      <div className="stack" style={{ gap: 12, alignItems: 'center' }}>
        <div role="application" aria-label={t("Drag or use the arrow keys to reposition the image")} tabIndex={0} onKeyDown={key}
          onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}
          style={{ width: VIEW, height: VIEW, position: 'relative', overflow: 'hidden', borderRadius: 12, background: '#111', touchAction: 'none', cursor: 'grab', userSelect: 'none' }}>
          {img && <img src={img.src} alt="" draggable={false} style={{ position: 'absolute', left: pos.x, top: pos.y, width: w, height: h, maxWidth: 'none', pointerEvents: 'none' }} />}
          <div aria-hidden style={{ position: 'absolute', inset: 0, borderRadius: '50%', boxShadow: '0 0 0 9999px rgba(0,0,0,.55)', pointerEvents: 'none' }} />
        </div>
        <div className="tiny muted">{t("Drag or use the arrow keys to reposition")}</div>
        <div className="row" style={{ gap: 10, width: VIEW }}>
          <button className="round" style={{ width: 30, height: 30 }} aria-label={t("Zoom out")} onClick={() => changeZoom(Math.max(1, zoom - 0.2))}><ZoomOut size={15} /></button>
          <input type="range" min={1} max={3} step={0.01} value={zoom} onChange={e => changeZoom(Number(e.target.value))} aria-label={t("Zoom")} style={{ flex: 1 }} />
          <button className="round" style={{ width: 30, height: 30 }} aria-label={t("Zoom in")} onClick={() => changeZoom(Math.min(3, zoom + 0.2))}><ZoomIn size={15} /></button>
        </div>
        <div className="tiny muted" style={{ textAlign: 'center' }}>{t("Your profile picture is public. It is checked automatically before anyone sees it. Don't use a photo of someone else, or of a child.")}</div>
        <ErrorNote error={save.error} />
        <div className="row" style={{ gap: 8, justifyContent: 'flex-end', width: '100%' }}>
          <button className="btn ghost" onClick={onClose}>{t("Cancel")}</button>
          <button className="btn primary" disabled={!img || save.isPending} onClick={() => save.mutate()}>{save.isPending ? t("Saving…") : t("Save")}</button>
        </div>
      </div>
    </Dialog>
  );
}
