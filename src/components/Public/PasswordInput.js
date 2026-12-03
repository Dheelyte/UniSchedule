'use client';

import { useState } from 'react';
import styles from './auth.module.css';

// An example that meets the password rules (8+ characters, an uppercase letter
// and a digit), so people see what's expected rather than a row of dots.
export const PASSWORD_EXAMPLE = 'e.g. Akoka@2026';

// A password box with an eye button to show or hide what's typed.
export default function PasswordInput({ id, placeholder = PASSWORD_EXAMPLE, ...props }) {
    const [visible, setVisible] = useState(false);
    const label = visible ? 'Hide password' : 'Show password';

    return (
        <div className={styles.passwordWrap}>
            <input
                id={id}
                type={visible ? 'text' : 'password'}
                className={`${styles.input} ${styles.passwordInput}`}
                placeholder={placeholder}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                {...props}
            />
            <button
                type="button"
                className={styles.revealBtn}
                onClick={() => setVisible((v) => !v)}
                aria-label={label}
                aria-controls={id}
                aria-pressed={visible}
                title={label}
            >
                {visible ? (
                    // Eye with a slash: the password is showing; click to hide it.
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94" />
                        <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" />
                        <path d="M14.12 14.12a3 3 0 1 1-4.24-4.24" />
                        <line x1="1" y1="1" x2="23" y2="23" />
                    </svg>
                ) : (
                    // Open eye: the password is hidden; click to show it.
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                        <circle cx="12" cy="12" r="3" />
                    </svg>
                )}
            </button>
        </div>
    );
}
