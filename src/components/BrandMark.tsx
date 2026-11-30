/** Tower crane on an ink tile. Same drawing as public/favicon.svg and the install icons (those are simplified for 16 px). */
export function BrandMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 48 48" className={className} aria-hidden>
      <rect width="48" height="48" rx="11" fill="var(--ink)" />
      <g fill="var(--hivis)">
        <path d="M21.5 12 24 4.5 26.5 12z" />
        <path d="M24 5.6 8 12M24 5.6 39 12" stroke="var(--hivis)" strokeWidth="1" fill="none" />
        <rect x="6.5" y="12" width="35" height="4" rx="1" />
        <rect x="8" y="16" width="7" height="5" rx="1" />
        <rect x="34.4" y="16" width="1.2" height="9.5" />
        <rect x="31.5" y="25.5" width="7" height="3" rx=".8" />
        <rect x="21.5" y="16" width="5" height="22" />
        <rect x="15" y="37.5" width="18" height="3.2" rx="1.6" />
      </g>
      <path d="M21.5 17l5 4.8-5 4.8 5 4.8-5 4.8" stroke="var(--ink)" strokeWidth="1.3" fill="none" />
    </svg>
  )
}
