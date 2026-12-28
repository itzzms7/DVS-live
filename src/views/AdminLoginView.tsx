import React, { useState, useEffect } from 'react';
import { BaseLayout } from '../components/BaseLayout';
import { AuthUser } from '../types/dvs';

interface AdminLoginViewProps {
  user: AuthUser | null;
  errorData?: string;
  pendingTotp?: { pendingToken: string; username: string } | null;
  isSubmitting?: boolean;
  onLogin: (username: string, password: string) => void;
  onVerifyTotp: (pendingToken: string, code: string) => void;
  onCancelTotp: () => void;
  onNavigate: (path: string) => void;
  onLogout: () => void;
}

export const AdminLoginView: React.FC<AdminLoginViewProps> = ({
  user,
  errorData,
  pendingTotp = null,
  isSubmitting = false,
  onLogin,
  onVerifyTotp,
  onCancelTotp,
  onNavigate,
  onLogout,
}) => {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [usernameError, setUsernameError] = useState('');
  const [passwordError, setPasswordError] = useState('');
  const [totpError, setTotpError] = useState('');

  useEffect(() => {
    if (pendingTotp) {
      setTotpCode('');
      setTotpError('');
      const inp = document.getElementById('input-admin-totp');
      if (inp) inp.focus();
    }
  }, [pendingTotp]);

  const handleSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    let valid = true;
    setUsernameError('');
    setPasswordError('');

    if (!username.trim()) {
      setUsernameError('Please enter your administrator username.');
      const userInp = document.getElementById('input-admin-username');
      if (userInp) userInp.focus();
      valid = false;
    }
    if (!password.trim()) {
      setPasswordError('Please enter your password.');
      if (valid) {
        const passInp = document.getElementById('input-admin-password');
        if (passInp) passInp.focus();
      }
      valid = false;
    }
    if (!valid) return;

    onLogin(username.trim(), password);
  };

  const handleTotpSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!pendingTotp) return;
    const clean = totpCode.trim();
    if (!clean) {
      setTotpError('Enter the 6-digit code from Google Authenticator or a recovery code.');
      const inp = document.getElementById('input-admin-totp');
      if (inp) inp.focus();
      return;
    }
    setTotpError('');
    onVerifyTotp(pendingTotp.pendingToken, clean);
  };

  const hero = (
    <section className="hero">
      <h1>{pendingTotp ? 'Authenticator Check' : 'Sign In'}</h1>
      <p>
        {pendingTotp
          ? `Enter the 6-digit code from Google Authenticator or a recovery code for ${pendingTotp.username}.`
          : 'Sign in with your authorized election staff or auditor credentials.'}
      </p>
    </section>
  );

  return (
    <BaseLayout
      title="Administrator Sign In — DVS Civic Elections"
      containerClass="page-container-narrow"
      navAdminActive
      user={user}
      onNavigate={onNavigate}
      onLogout={onLogout}
      hero={hero}
    >
      <div className="card">
        {errorData && (
          <p className="feedback-panel is-visible feedback-error" role="alert">
            {errorData}
          </p>
        )}

        <div className="form-container">
          {pendingTotp ? (
            <form
              name="f2"
              method="post"
              action="/api/auth/staff/verify-totp/"
              noValidate
              onSubmit={handleTotpSubmit}
            >
              <div className="form-group">
                <label htmlFor="input-admin-totp">Verification Code</label>
                <input
                  type="text"
                  id="input-admin-totp"
                  name="code"
                  className={`inp${totpError ? ' inp-invalid' : ''}`}
                  aria-invalid={totpError ? 'true' : undefined}
                  aria-describedby={totpError ? 'error-admin-totp' : undefined}
                  autoComplete="one-time-code"
                  maxLength={12}
                  placeholder="6-digit code or XXXX-XXXX"
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value)}
                  required
                />
                <p
                  id="error-admin-totp"
                  className={`field-error${totpError ? ' is-visible' : ''}`}
                  role="alert"
                >
                  {totpError}
                </p>
              </div>

              <div className="action-row">
                <button type="submit" className="btn btn-primary" disabled={isSubmitting}>
                  {isSubmitting ? 'Verifying...' : 'Verify'}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={isSubmitting}
                  onClick={() => {
                    setTotpCode('');
                    setPassword('');
                    onCancelTotp();
                  }}
                >
                  Back
                </button>
              </div>
            </form>
          ) : (
            <form
              name="f1"
              method="post"
              action="/AdminLogin"
              data-validate="admin-login"
              noValidate
              onSubmit={handleSubmit}
            >
              <div className="form-group">
                <label htmlFor="input-admin-username">Username</label>
                <input
                  type="text"
                  id="input-admin-username"
                  name="username"
                  className={`inp${usernameError ? ' inp-invalid' : ''}`}
                  aria-invalid={usernameError ? 'true' : undefined}
                  aria-describedby={usernameError ? 'error-admin-username' : undefined}
                  autoComplete="username"
                  placeholder="Enter your staff username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  required
                />
                <p
                  id="error-admin-username"
                  className={`field-error${usernameError ? ' is-visible' : ''}`}
                  role="alert"
                >
                  {usernameError}
                </p>
              </div>

              <div className="form-group">
                <label htmlFor="input-admin-password">Password</label>
                <input
                  type="password"
                  id="input-admin-password"
                  name="password"
                  className={`inp${passwordError ? ' inp-invalid' : ''}`}
                  aria-invalid={passwordError ? 'true' : undefined}
                  aria-describedby={passwordError ? 'error-admin-password' : undefined}
                  autoComplete="current-password"
                  placeholder="Enter your password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                />
                <p
                  id="error-admin-password"
                  className={`field-error${passwordError ? ' is-visible' : ''}`}
                  role="alert"
                >
                  {passwordError}
                </p>
              </div>

              <div className="form-group">
                <button type="submit" className="btn btn-primary" disabled={isSubmitting}>
                  {isSubmitting ? 'Signing In...' : 'Sign In'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </BaseLayout>
  );
};
