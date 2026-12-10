import { Outlet } from 'react-router';

/** Frame for signed-out pages: sign-in, registration, password reset and invitations. */
export function AuthLayout() {
  return (
    <div className="qr-auth">
      <main id="main-content" className="qr-auth__panel">
        <p className="qr-auth__brand">QuoteRing</p>
        <Outlet />
      </main>
    </div>
  );
}
