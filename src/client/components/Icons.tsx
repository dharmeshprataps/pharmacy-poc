import type { SVGProps } from 'react'

export type IconName =
  | 'dashboard'
  | 'billing'
  | 'invoices'
  | 'catalogue'
  | 'inventory'
  | 'barcode'
  | 'receiving'
  | 'imports'
  | 'scanner'
  | 'reorder'
  | 'expiry'
  | 'thermometer'
  | 'customers'
  | 'orders'
  | 'offers'
  | 'prescriptions'
  | 'suppliers'
  | 'closing'
  | 'reports'
  | 'settings'
  | 'lock'
  | 'logout'
  | 'menu'
  | 'keyboard'
  | 'sidebar'
  | 'close'
  | 'plus'
  | 'search'
  | 'chevronRight'
  | 'chevronDown'
  | 'check'
  | 'alert'
  | 'info'
  | 'wifiOff'
  | 'shield'
  | 'arrowRight'
  | 'user'
  | 'clock'
  | 'refresh'
  | 'download'
  | 'upload'
  | 'edit'
  | 'eye'
  | 'eyeOff'
  | 'store'
  | 'sparkle'
  | 'arrowLeft'

const paths: Record<IconName, React.ReactNode> = {
  dashboard: (
    <>
      <rect x="3" y="3" width="7" height="9" rx="1.6" />
      <rect x="14" y="3" width="7" height="5" rx="1.6" />
      <rect x="14" y="12" width="7" height="9" rx="1.6" />
      <rect x="3" y="16" width="7" height="5" rx="1.6" />
    </>
  ),
  billing: (
    <>
      <path d="M4 3.5h16v17l-2.7-1.9-2.7 1.9-2.6-1.9-2.7 1.9-2.6-1.9L4 20.5z" />
      <path d="M8 8h8M8 12h5" />
    </>
  ),
  invoices: (
    <>
      <path d="M6 3h8l4 4v14H6z" />
      <path d="M14 3v4h4M9 12h6M9 16h6" />
    </>
  ),
  catalogue: (
    <>
      <rect x="3" y="8" width="18" height="8" rx="4" />
      <path d="M12 8v8M7.5 11.2h.01M16.5 12.8h.01" />
    </>
  ),
  barcode: (
    <>
      <path d="M4 5v14M7.5 5v14M10.5 5v14M14 5v14M17 5v14M20 5v14" />
    </>
  ),
  inventory: (
    <>
      <path d="M3.8 7.2 12 3l8.2 4.2v9.6L12 21l-8.2-4.2z" />
      <path d="m3.8 7.2 8.2 4.1 8.2-4.1M12 11.3V21" />
    </>
  ),
  imports: (
    <>
      <path d="M4 14.5v4A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5v-4" />
      <path d="M12 3.5v11M8 11l4 4 4-4" />
    </>
  ),
  receiving: (
    <>
      <path d="M3 6h10v10H3zM13 9h4l3 3v4h-7z" />
      <circle cx="7" cy="18" r="1.8" />
      <circle cx="17" cy="18" r="1.8" />
      <path d="M8 10v3M6.5 11.5h3" />
    </>
  ),
  scanner: (
    <>
      <path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3" />
      <path d="M7 9h2v2H7zM11 9h2v2h-2zM15 9h2v2h-2zM7 13h2v2H7zM11 13h2v2h-2zM15 13h2v2h-2z" />
    </>
  ),
  reorder: (
    <>
      <path d="M5 4h14v16l-2.3-1.5L14.4 20 12 18.5 9.6 20l-2.3-1.5L5 20z" />
      <path d="M9 8h6M9 12h6" />
    </>
  ),
  expiry: (
    <>
      <rect x="3.5" y="5" width="17" height="15.5" rx="2.2" />
      <path d="M7.5 3v4M16.5 3v4M3.5 9.5h17M8 14h2M14 14h2M8 17.2h2" />
    </>
  ),
  thermometer: (
    <>
      <path d="M10 14.8V5.5a2 2 0 0 1 4 0v9.3a4 4 0 1 1-4 0z" />
      <path d="M12 9v7.2" />
    </>
  ),
  customers: (
    <>
      <circle cx="9" cy="8" r="3.2" />
      <path d="M2.8 20c.4-3.6 2.8-5.6 6.2-5.6s5.8 2 6.2 5.6" />
      <path d="M16 5.2a3 3 0 0 1 0 5.7M17.6 14.8c2.1.6 3.3 2.4 3.6 5.2" />
    </>
  ),
  orders: (
    <>
      <path d="M5 4h14a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H9l-5 4V5a1 1 0 0 1 1-1z" />
      <path d="M8.5 8.5h7M8.5 12h4.5" />
    </>
  ),
  offers: (
    <>
      <path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z" />
      <circle cx="7.5" cy="7.5" r="1.4" />
    </>
  ),
  prescriptions: (
    <>
      <path d="M7 3h10v18H7z" />
      <path d="M10 8h4M12 6v4M10 14.5h4M10 17.5h2.5" />
    </>
  ),
  suppliers: (
    <>
      <path d="M4 21V8l8-4 8 4v13" />
      <path d="M9 21v-6h6v6M8 10h.01M12 10h.01M16 10h.01M8 13h.01M12 13h.01M16 13h.01" />
    </>
  ),
  closing: (
    <>
      <rect x="3" y="6" width="18" height="13" rx="2.2" />
      <path d="M3 10h18M16 14.5h2" />
    </>
  ),
  reports: (
    <>
      <path d="M4 20V10M10 20V4M16 20v-7M22 20H2" />
      <path d="M4 10l6-6 6 6 5-4" />
    </>
  ),
  settings: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2.8 2.8-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6v.2h-4V21a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1L4.2 17l.1-.1a1.7 1.7 0 0 0 .3-1.9A1.7 1.7 0 0 0 3 14H2.8v-4H3a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9L4.2 7 7 4.2l.1.1a1.7 1.7 0 0 0 1.9.3A1.7 1.7 0 0 0 10 3V2.8h4V3a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1L19.8 7l-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1h.2v4H21a1.7 1.7 0 0 0-1.6 1z" />
    </>
  ),
  lock: (
    <>
      <rect x="4.5" y="10" width="15" height="10.5" rx="2.2" />
      <path d="M8 10V7.5a4 4 0 0 1 8 0V10M12 14.5v2.5" />
    </>
  ),
  logout: (
    <>
      <path d="M9 4H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h4M15 8l4 4-4 4M19 12H9" />
    </>
  ),
  menu: <path d="M4 7h16M4 12h16M4 17h16" />,
  keyboard: (
    <>
      <rect x="2.5" y="5.5" width="19" height="13" rx="2.4" />
      <path d="M6 9.5h1M9 9.5h1M12 9.5h1M15 9.5h1M18 9.5h.5M7 12.5h1M10 12.5h1M13 12.5h1M16 12.5h1M8 15.5h8" />
    </>
  ),
  sidebar: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2.2" />
      <path d="M9 4v16M5.6 8h1.2M5.6 11h1.2M5.6 14h1.2" />
    </>
  ),
  close: <path d="m6 6 12 12M18 6 6 18" />,
  plus: <path d="M12 5v14M5 12h14" />,
  search: (
    <>
      <circle cx="10.5" cy="10.5" r="6.5" />
      <path d="m16 16 5 5" />
    </>
  ),
  chevronRight: <path d="m9 5 7 7-7 7" />,
  chevronDown: <path d="m5 9 7 7 7-7" />,
  check: <path d="m4 12.5 5 5L20 6.5" />,
  alert: (
    <>
      <path d="M12 3 2.8 20h18.4z" />
      <path d="M12 9v5M12 17.2h.01" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v6M12 7.5h.01" />
    </>
  ),
  wifiOff: (
    <>
      <path d="M2 5.5a17 17 0 0 1 4-2.1M8.2 31.9l.01.01M9 8.2a15 15 0 0 1 4.8.9M13.5 12.4a11 11 0 0 1 3.6 2M17 16.6a6 6 0 0 1 1.8 1.4M8 15a9 9 0 0 1 2-1.4M14 18.7a3 3 0 0 1 2.6.8" />
      <path d="M2 2l20 20" />
    </>
  ),
  shield: (
    <>
      <path d="M12 3 4.5 6v5.5c0 4.5 3 8.1 7.5 9.5 4.5-1.4 7.5-5 7.5-9.5V6z" />
      <path d="m8.8 11.8 2.3 2.3 4.2-4.5" />
    </>
  ),
  arrowRight: <path d="M4 12h16M14 6l6 6-6 6" />,
  arrowLeft: <path d="M20 12H4M10 6l-6 6 6 6" />,
  user: (
    <>
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21c.5-4.5 3.6-7 8-7s7.5 2.5 8 7" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3.5 2" />
    </>
  ),
  refresh: (
    <>
      <path d="M20 7v5h-5M4 17v-5h5" />
      <path d="M6.1 8.2A7 7 0 0 1 19.5 12M17.9 15.8A7 7 0 0 1 4.5 12" />
    </>
  ),
  download: (
    <>
      <path d="M12 4v11M7.5 10.5 12 15l4.5-4.5" />
      <path d="M4.5 19.5h15" />
    </>
  ),
  upload: (
    <>
      <path d="M12 15V4M7.5 8.5 12 4l4.5 4.5" />
      <path d="M4.5 19.5h15" />
    </>
  ),
  edit: (
    <>
      <path d="M4 20h4L19 9l-4-4L4 16z" />
      <path d="m13.5 6.5 4 4" />
    </>
  ),
  eye: (
    <>
      <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  eyeOff: (
    <>
      <path d="M3 3l18 18M10.6 5.7A10 10 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a17 17 0 0 1-2.7 3.6M6.2 6.7A16 16 0 0 0 2.5 12S6 18.5 12 18.5a10 10 0 0 0 3.4-.6" />
      <path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" />
    </>
  ),
  store: (
    <>
      <path d="M3.5 9 5 4h14l1.5 5M4.5 9v11h15V9M9 20v-6h6v6" />
      <path d="M3.5 9a2.8 2.8 0 0 0 5.6 0 2.8 2.8 0 0 0 5.6 0 2.8 2.8 0 0 0 5.6 0" />
    </>
  ),
  sparkle: (
    <>
      <path d="M12 3c.6 4.8 3.2 7.4 8 8-4.8.6-7.4 3.2-8 8-.6-4.8-3.2-7.4-8-8 4.8-.6 7.4-3.2 8-8z" />
      <path d="M19 16c.2 1.6 1 2.4 2.5 2.5-1.5.2-2.3 1-2.5 2.5-.2-1.5-1-2.3-2.5-2.5 1.5-.1 2.3-.9 2.5-2.5z" />
    </>
  ),
}

export function Icon({ name, size = 20, className, ...rest }: { name: IconName; size?: number; className?: string } & Omit<SVGProps<SVGSVGElement>, 'name'>) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={className}
      {...rest}
    >
      {paths[name]}
    </svg>
  )
}
