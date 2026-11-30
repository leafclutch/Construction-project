import { Building2, FileText, LayoutList, Ruler, ShieldCheck, Truck, UsersRound } from 'lucide-react'
import type { ReactNode } from 'react'
import { Link } from 'react-router'
import { BrandMark } from '../components/BrandMark'
import { APP_NAME } from '../lib/brand'

// Same icons as the site page, so the login already shows what's inside.
const RECORDS = [
  [UsersRound, 'Labour and wages'],
  [Truck, 'Materials'],
  [FileText, 'VAT bills'],
  [Ruler, 'Steel (BBS)'],
  [LayoutList, 'BOQ'],
  [Building2, 'Drawings'],
] as const

const condensed = { fontVariationSettings: "'wdth' 80" }

type Props = { title: string; subtitle?: string; children: ReactNode; footer?: ReactNode; platform?: boolean }

/** Logged-out and blocked screens: brand panel (a band on phones) + the form. `platform` = super admin pages. */
export function AuthLayout({ title, subtitle, children, footer, platform }: Props) {
  return (
    <div className="flex min-h-dvh flex-col bg-bg lg:flex-row">
      <aside className="flex flex-col bg-ink text-ink-text lg:sticky lg:top-0 lg:h-dvh lg:w-[44%] lg:max-w-xl">
        <div className="flex items-center justify-between gap-3 px-5 py-4 sm:px-8 lg:py-8 xl:px-12">
          <Link to="/" className="inline-flex items-center gap-2.5 rounded-md">
            <BrandMark className="size-9" />
            <span className="text-lg font-bold tracking-tight" style={{ fontVariationSettings: "'wdth' 85" }}>
              {APP_NAME}
            </span>
          </Link>
          {platform && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-hivis/40 px-2.5 py-1 text-xs font-semibold text-hivis">
              <ShieldCheck className="size-3.5" aria-hidden />
              Super admin
            </span>
          )}
        </div>

        <div className="hidden flex-1 flex-col justify-center px-8 pb-12 lg:flex xl:px-12">
          {platform ? (
            <>
              <p className="text-4xl font-bold leading-[1.05] tracking-tight" style={condensed}>
                Firms, owners
                <br />
                <span className="text-hivis">and support.</span>
              </p>
              <p className="mt-4 max-w-sm text-ink-muted">
                Create firms and their owner logins, pause a firm, reset an owner's password, and open a firm read-only when they ask for help.
              </p>
            </>
          ) : (
            <>
              <p className="text-4xl font-bold leading-[1.05] tracking-tight" style={condensed}>
                Every site record.
                <br />
                <span className="text-hivis">One place.</span>
              </p>
              <p className="mt-4 max-w-sm text-ink-muted">
                Your site team adds the day's labour, deliveries and bills from their phones. You see every site, and every rupee, from anywhere.
              </p>
              <ul className="mt-8 grid max-w-sm grid-cols-2 gap-x-6 gap-y-3 text-sm">
                {RECORDS.map(([Icon, label]) => (
                  <li key={label} className="flex items-center gap-2.5">
                    <Icon className="size-4 shrink-0 text-hivis" aria-hidden />
                    {label}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>

        {/* Site-barrier stripe: the band's edge on phones, the panel's foot on big screens. */}
        <div aria-hidden className="h-2 shrink-0 bg-[repeating-linear-gradient(-45deg,var(--hivis)_0_10px,transparent_10px_20px)]" />
      </aside>

      <main className="flex flex-1 items-start justify-center px-4 pb-16 pt-8 sm:items-center sm:px-6 sm:py-12">
        <div className="w-full max-w-sm sm:max-w-md sm:rounded-xl sm:border sm:border-line sm:bg-surface sm:p-8">
          <h1 className="text-[1.75rem] font-bold leading-tight tracking-tight" style={{ fontVariationSettings: "'wdth' 85" }}>
            {title}
          </h1>
          {subtitle && <p className="mt-2 text-sm text-muted">{subtitle}</p>}
          <div className="mt-6">{children}</div>
          {footer && <div className="mt-6 border-t border-line pt-5 text-sm text-muted">{footer}</div>}
        </div>
      </main>
    </div>
  )
}
