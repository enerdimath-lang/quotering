import { SkipLink } from '@quotering/ui';
import { NavLink, Outlet } from 'react-router';

export interface NavItem {
  to: string;
  label: string;
}

export interface NavSection {
  title: string;
  items: NavItem[];
}

/**
 * One definition drives the whole navigation. Later phases filter it by role, plan, feature flag
 * and industry template before rendering.
 */
export const NAVIGATION: NavSection[] = [
  { title: 'Platform', items: [{ to: '/system', label: 'System status' }] },
];

export function AppLayout({ navigation = NAVIGATION }: { navigation?: NavSection[] }) {
  return (
    <div className="qr-shell">
      <SkipLink />
      <aside className="qr-shell__sidebar">
        <NavLink to="/" className="qr-shell__brand">
          QuoteRing
        </NavLink>
        <nav aria-label="Main">
          {navigation.map((section) => (
            <div key={section.title}>
              <p className="qr-nav__section" id={`nav-${section.title}`}>
                {section.title}
              </p>
              <ul className="qr-nav" aria-labelledby={`nav-${section.title}`}>
                {section.items.map((item) => (
                  <li key={item.to}>
                    <NavLink to={item.to} className="qr-nav__link">
                      {item.label}
                    </NavLink>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>
      </aside>
      <main id="main-content" className="qr-shell__main" tabIndex={-1}>
        <div className="qr-shell__content">
          <Outlet />
        </div>
      </main>
    </div>
  );
}
