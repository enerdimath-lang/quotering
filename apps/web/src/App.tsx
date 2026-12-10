import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { lazy } from 'react';
import { Route, Routes } from 'react-router';
import { AppLayout } from './layouts/AppLayout';
import { AuthLayout } from './layouts/AuthLayout';
import { PlatformGate, RequireAuth, TenantGate } from './lib/session';
import { InvitePage } from './pages/auth/InvitePage';
import { LoginPage } from './pages/auth/LoginPage';
import { ForgotPasswordPage, ResetPasswordPage, VerifyEmailPage } from './pages/auth/PasswordPages';
import { RegisterPage } from './pages/auth/RegisterPage';
import { HomePage } from './pages/HomePage';
import { NotFoundPage } from './pages/NotFoundPage';
import { OverviewPage } from './pages/tenant/OverviewPage';

// Pages behind sign-in load on demand, so the sign-in page stays small.
const AccountPage = lazy(() =>
  import('./pages/AccountPage').then((m) => ({ default: m.AccountPage })),
);
const PlatformTenantsPage = lazy(() =>
  import('./pages/platform/PlatformPages').then((m) => ({ default: m.PlatformTenantsPage })),
);
const PlatformUsersPage = lazy(() =>
  import('./pages/platform/PlatformPages').then((m) => ({ default: m.PlatformUsersPage })),
);
const SystemStatusPage = lazy(() =>
  import('./pages/SystemStatusPage').then((m) => ({ default: m.SystemStatusPage })),
);
const AuditLogPage = lazy(() =>
  import('./pages/tenant/AuditLogPage').then((m) => ({ default: m.AuditLogPage })),
);
const BusinessSettingsPage = lazy(() =>
  import('./pages/tenant/BusinessSettingsPage').then((m) => ({ default: m.BusinessSettingsPage })),
);
const TeamPage = lazy(() =>
  import('./pages/tenant/TeamPage').then((m) => ({ default: m.TeamPage })),
);

export function App({ queryClient }: { queryClient: QueryClient }) {
  return (
    <QueryClientProvider client={queryClient}>
      <Routes>
        <Route element={<AuthLayout />}>
          <Route path="login" element={<LoginPage />} />
          <Route path="register" element={<RegisterPage />} />
          <Route path="forgot-password" element={<ForgotPasswordPage />} />
          <Route path="reset-password" element={<ResetPasswordPage />} />
          <Route path="verify-email" element={<VerifyEmailPage />} />
          <Route path="invite" element={<InvitePage />} />
        </Route>

        <Route element={<RequireAuth />}>
          <Route element={<AppLayout />}>
            <Route index element={<HomePage />} />
            <Route path="account" element={<AccountPage />} />
            <Route path="t/:tenantId" element={<TenantGate />}>
              <Route index element={<OverviewPage />} />
              <Route path="team" element={<TeamPage />} />
              <Route path="settings" element={<BusinessSettingsPage />} />
              <Route path="audit" element={<AuditLogPage />} />
            </Route>
            <Route element={<PlatformGate />}>
              <Route path="platform/tenants" element={<PlatformTenantsPage />} />
              <Route path="platform/users" element={<PlatformUsersPage />} />
              <Route path="system" element={<SystemStatusPage />} />
            </Route>
            <Route path="*" element={<NotFoundPage />} />
          </Route>
        </Route>
      </Routes>
    </QueryClientProvider>
  );
}
