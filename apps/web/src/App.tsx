import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { LoadingState } from '@quotering/ui';
import { lazy, Suspense } from 'react';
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
const PlatformNumbersPage = lazy(() =>
  import('./pages/platform/PlatformPages').then((m) => ({ default: m.PlatformNumbersPage })),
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
const SetupPage = lazy(() =>
  import('./pages/setup/SetupPage').then((m) => ({ default: m.SetupPage })),
);
const ServicesPage = lazy(() =>
  import('./pages/setup/ServicesPage').then((m) => ({ default: m.ServicesPage })),
);
const HoursPage = lazy(() =>
  import('./pages/setup/HoursPage').then((m) => ({ default: m.HoursPage })),
);
const ServiceAreaPage = lazy(() =>
  import('./pages/setup/ServiceAreaPage').then((m) => ({ default: m.ServiceAreaPage })),
);
const PricingPage = lazy(() =>
  import('./pages/setup/PricingPage').then((m) => ({ default: m.PricingPage })),
);
const AssistantPage = lazy(() =>
  import('./pages/setup/AssistantPage').then((m) => ({ default: m.AssistantPage })),
);
const AlertsPage = lazy(() =>
  import('./pages/setup/AlertsPage').then((m) => ({ default: m.AlertsPage })),
);
const SkillsPage = lazy(() =>
  import('./pages/setup/AlertsPage').then((m) => ({ default: m.SkillsPage })),
);
const CallsPage = lazy(() =>
  import('./pages/calls/CallsPage').then((m) => ({ default: m.CallsPage })),
);
const PhonePage = lazy(() =>
  import('./pages/setup/PhonePage').then((m) => ({ default: m.PhonePage })),
);
const LeadsPage = lazy(() =>
  import('./pages/leads/LeadsPage').then((m) => ({ default: m.LeadsPage })),
);
const LeadDetailPage = lazy(() =>
  import('./pages/leads/LeadDetailPage').then((m) => ({ default: m.LeadDetailPage })),
);
const DuplicatesPage = lazy(() =>
  import('./pages/leads/LeadDetailPage').then((m) => ({ default: m.DuplicatesPage })),
);
const InboxPage = lazy(() =>
  import('./pages/inbox/InboxPage').then((m) => ({ default: m.InboxPage })),
);
const ConversationPage = lazy(() =>
  import('./pages/inbox/ConversationPage').then((m) => ({ default: m.ConversationPage })),
);
const SchedulePage = lazy(() =>
  import('./pages/schedule/SchedulePage').then((m) => ({ default: m.SchedulePage })),
);
const BookPage = lazy(() =>
  import('./pages/schedule/BookPage').then((m) => ({ default: m.BookPage })),
);
const AppointmentPage = lazy(() =>
  import('./pages/schedule/AppointmentPage').then((m) => ({ default: m.AppointmentPage })),
);
const BookingRulesPage = lazy(() =>
  import('./pages/setup/BookingRulesPage').then((m) => ({ default: m.BookingRulesPage })),
);
const PricingRulesPage = lazy(() =>
  import('./pages/setup/PricingRulesPage').then((m) => ({ default: m.PricingRulesPage })),
);
const QuotesPage = lazy(() =>
  import('./pages/quotes/QuotesPage').then((m) => ({ default: m.QuotesPage })),
);
const NewQuotePage = lazy(() =>
  import('./pages/quotes/QuotesPage').then((m) => ({ default: m.NewQuotePage })),
);
const QuotePage = lazy(() =>
  import('./pages/quotes/QuotePage').then((m) => ({ default: m.QuotePage })),
);
const ReportsPage = lazy(() =>
  import('./pages/reports/ReportsPage').then((m) => ({ default: m.ReportsPage })),
);
const IntegrationsPage = lazy(() =>
  import('./pages/integrations/IntegrationsPage').then((m) => ({ default: m.IntegrationsPage })),
);
const CampaignsPage = lazy(() =>
  import('./pages/campaigns/CampaignsPage').then((m) => ({ default: m.CampaignsPage })),
);
const NewCampaignPage = lazy(() =>
  import('./pages/campaigns/CampaignsPage').then((m) => ({ default: m.NewCampaignPage })),
);
const CampaignPage = lazy(() =>
  import('./pages/campaigns/CampaignsPage').then((m) => ({ default: m.CampaignPage })),
);
const ReviewsPage = lazy(() =>
  import('./pages/reviews/ReviewsPage').then((m) => ({ default: m.ReviewsPage })),
);
const FeedbackPage = lazy(() =>
  import('./pages/public/FeedbackPage').then((m) => ({ default: m.FeedbackPage })),
);
const PaymentDonePage = lazy(() =>
  import('./pages/public/FeedbackPage').then((m) => ({ default: m.PaymentDonePage })),
);
const PlanPage = lazy(() =>
  import('./pages/tenant/PlanPage').then((m) => ({ default: m.PlanPage })),
);
const JobsPage = lazy(() =>
  import('./pages/platform/JobsPage').then((m) => ({ default: m.JobsPage })),
);
const QuoteViewPage = lazy(() =>
  import('./pages/public/QuoteViewPage').then((m) => ({ default: m.QuoteViewPage })),
);
const UploadPage = lazy(() =>
  import('./pages/public/QuoteViewPage').then((m) => ({ default: m.UploadPage })),
);
const ChatPage = lazy(() =>
  import('./pages/public/ChatPage').then((m) => ({ default: m.ChatPage })),
);
const DemoPage = lazy(() => import('./pages/demo/DemoPage').then((m) => ({ default: m.DemoPage })));
const RequestPage = lazy(() =>
  import('./pages/public/RequestPage').then((m) => ({ default: m.RequestPage })),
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

        {/* A sandbox with sample data. No account is needed and no API is called. */}
        <Route
          path="demo"
          element={
            <Suspense fallback={<LoadingState label="Loading" />}>
              <DemoPage />
            </Suspense>
          }
        />

        {/* The public request form of a business. No account is needed. */}
        <Route
          path="r/:slug"
          element={
            <Suspense fallback={<LoadingState label="Loading" />}>
              <RequestPage />
            </Suspense>
          }
        />

        {/* The public chat of a business. No account is needed. */}
        <Route
          path="c/:slug"
          element={
            <Suspense fallback={<LoadingState label="Loading" />}>
              <ChatPage />
            </Suspense>
          }
        />

        {/* A customer's page for one quote. The link is the permission. */}
        <Route
          path="q/:slug/:token"
          element={
            <Suspense fallback={<LoadingState label="Loading" />}>
              <QuoteViewPage />
            </Suspense>
          }
        />

        {/* A customer's page for saying how a visit went. The link is the permission. */}
        <Route
          path="f/:slug/:token"
          element={
            <Suspense fallback={<LoadingState label="Loading" />}>
              <FeedbackPage />
            </Suspense>
          }
        />

        {/* Where Stripe sends a customer back to. It confirms nothing. */}
        <Route
          path="p/:slug/done"
          element={
            <Suspense fallback={<LoadingState label="Loading" />}>
              <PaymentDonePage />
            </Suspense>
          }
        />

        {/* A customer's page for sending photos. The link is the permission. */}
        <Route
          path="u/:slug/:token"
          element={
            <Suspense fallback={<LoadingState label="Loading" />}>
              <UploadPage />
            </Suspense>
          }
        />

        <Route element={<RequireAuth />}>
          <Route element={<AppLayout />}>
            <Route index element={<HomePage />} />
            <Route path="account" element={<AccountPage />} />
            <Route path="t/:tenantId" element={<TenantGate />}>
              <Route index element={<OverviewPage />} />
              <Route path="leads" element={<LeadsPage />} />
              <Route path="leads/:leadId" element={<LeadDetailPage />} />
              <Route path="duplicates" element={<DuplicatesPage />} />
              <Route path="inbox" element={<InboxPage />} />
              <Route path="inbox/:conversationId" element={<ConversationPage />} />
              <Route path="calendar" element={<SchedulePage />} />
              <Route path="calendar/book" element={<BookPage />} />
              <Route path="calendar/:appointmentId" element={<AppointmentPage />} />
              <Route path="booking-rules" element={<BookingRulesPage />} />
              <Route path="quotes" element={<QuotesPage />} />
              <Route path="quotes/new" element={<NewQuotePage />} />
              <Route path="quotes/:quoteId" element={<QuotePage />} />
              <Route path="pricing-rules" element={<PricingRulesPage />} />
              <Route path="reports" element={<ReportsPage />} />
              <Route path="integrations" element={<IntegrationsPage />} />
              <Route path="campaigns" element={<CampaignsPage />} />
              <Route path="campaigns/new" element={<NewCampaignPage />} />
              <Route path="campaigns/:campaignId" element={<CampaignPage />} />
              <Route path="reviews" element={<ReviewsPage />} />
              <Route path="plan" element={<PlanPage />} />
              <Route path="calls" element={<CallsPage />} />
              <Route path="phone" element={<PhonePage />} />
              <Route path="team" element={<TeamPage />} />
              <Route path="settings" element={<BusinessSettingsPage />} />
              <Route path="setup" element={<SetupPage />} />
              <Route path="services" element={<ServicesPage />} />
              <Route path="hours" element={<HoursPage />} />
              <Route path="service-area" element={<ServiceAreaPage />} />
              <Route path="pricing" element={<PricingPage />} />
              <Route path="assistant" element={<AssistantPage />} />
              <Route path="alerts" element={<AlertsPage />} />
              <Route path="skills" element={<SkillsPage />} />
              <Route path="audit" element={<AuditLogPage />} />
            </Route>
            <Route element={<PlatformGate />}>
              <Route path="platform/tenants" element={<PlatformTenantsPage />} />
              <Route path="platform/users" element={<PlatformUsersPage />} />
              <Route path="platform/numbers" element={<PlatformNumbersPage />} />
              <Route path="system" element={<SystemStatusPage />} />
              <Route path="platform/jobs" element={<JobsPage />} />
            </Route>
            <Route path="*" element={<NotFoundPage />} />
          </Route>
        </Route>
      </Routes>
    </QueryClientProvider>
  );
}
