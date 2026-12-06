import { useState, type InputHTMLAttributes } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { t } from '../i18n';

/**
 * Password field with an eye button to show or hide what you typed. Display only: the value is never stored or sent
 * anywhere new. While visible, spell-check and auto-correct stay off so the browser doesn't send it to a spelling service.
 */
export function PasswordInput(props: Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>) {
  const [show, setShow] = useState(false);
  return (
    <div className="pw-wrap">
      <input {...props} className="input" type={show ? 'text' : 'password'} spellCheck={false} autoCorrect="off" autoCapitalize="none" />
      <button type="button" className="pw-toggle" onClick={() => setShow(s => !s)} aria-pressed={show}
        aria-label={show ? t('Hide password') : t('Show password')} title={show ? t('Hide password') : t('Show password')}>
        {show ? <EyeOff size={18} aria-hidden /> : <Eye size={18} aria-hidden />}
      </button>
    </div>
  );
}
