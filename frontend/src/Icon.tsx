import type { ReactNode, SVGProps } from 'react'

export type IconName =
  | 'menu'
  | 'search'
  | 'plus'
  | 'message'
  | 'chevron'
  | 'more'
  | 'edit'
  | 'trash'
  | 'sun'
  | 'moon'
  | 'monitor'
  | 'close'
  | 'send'
  | 'stop'
  | 'mic'
  | 'paperclip'
  | 'copy'
  | 'check'
  | 'sparkle'
  | 'globe'
  | 'arrow'
  | 'info'
  | 'refresh'
  | 'file'
  | 'folder'
  | 'pin'
  | 'archive'
  | 'glasses'
  | 'waveform'
  | 'volume'
  | 'settings'
  | 'user'
  | 'keyboard'
  | 'grid'
  | 'plugin'
  | 'github'
  | 'briefcase'
  | 'zap'
  | 'panel'
  | 'logout'

const paths: Record<IconName, ReactNode> = {
  plugin: <><path d="m14 7 4-4m-1 7 4-4M7 17l-4 4M8 4l12 12M9 5 5 9a7 7 0 0 0 10 10l4-4" /></>,
  github: <><path d="M8 21v-3c-4 1-4-2-5-2m13 5v-4c0-1-.4-1.6-1-2 4-.5 6-2.1 6-6 0-1.6-.6-3-1.5-4 .3-1 .3-2 0-3-1.5 0-3 .9-4 1.5a14 14 0 0 0-7 0C7 2.7 6 2 4.5 2c-.3 1-.3 2 0 3C3.6 6 3 7.4 3 9c0 3.9 2 5.5 6 6-.6.4-1 1-1 2" /></>,
  menu: <><path d="M4 7h16M4 12h16M4 17h16" /></>,
  search: <><circle cx="10.8" cy="10.8" r="6.8" /><path d="m16 16 4.2 4.2" /></>,
  plus: <><path d="M12 5v14M5 12h14" /></>,
  message: <><path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H5l1.9-3.2A7.5 7.5 0 1 1 20 11.5Z" /><path d="M8.5 11.5h7M8.5 14.5h4" /></>,
  chevron: <><path d="m7 10 5 5 5-5" /></>,
  more: <><circle cx="5" cy="12" r="1" fill="currentColor" stroke="none" /><circle cx="12" cy="12" r="1" fill="currentColor" stroke="none" /><circle cx="19" cy="12" r="1" fill="currentColor" stroke="none" /></>,
  edit: <><path d="m4 16.5-.8 4.3 4.3-.8L19 8.5 15.5 5 4 16.5Z" /><path d="m13.8 6.7 3.5 3.5M4 21h16" /></>,
  trash: <><path d="M4 7h16M10 11v6m4-6v6M6.5 7l.8 13h9.4l.8-13M9 7V4h6v3" /></>,
  sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></>,
  moon: <><path d="M20.2 15.1A8.7 8.7 0 0 1 8.9 3.8 8.7 8.7 0 1 0 20.2 15.1Z" /></>,
  monitor: <><rect x="3" y="4" width="18" height="13" rx="2" /><path d="M8 21h8m-4-4v4" /></>,
  close: <><path d="m6 6 12 12M18 6 6 18" /></>,
  send: <><path d="M5 12h14M13 5l7 7-7 7" /></>,
  stop: <><rect x="6.5" y="6.5" width="11" height="11" rx="2" fill="currentColor" stroke="none" /></>,
  mic: <><rect x="9" y="3" width="6" height="12" rx="3" /><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3m-4 0h8" /></>,
  paperclip: <><path d="m8.5 12.5 6.9-6.9a3.2 3.2 0 0 1 4.5 4.5l-9.2 9.2a5 5 0 0 1-7.1-7.1l9.1-9.1" /></>,
  copy: <><rect x="8" y="8" width="12" height="13" rx="2" /><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" /></>,
  check: <><path d="m5 12 4.2 4.2L19 6.5" /></>,
  sparkle: <><path d="m12 3 1.5 6.5L20 12l-6.5 1.5L12 20l-1.5-6.5L4 12l6.5-2.5L12 3Z" /><path d="m19 2 .6 2.4L22 5l-2.4.6L19 8l-.6-2.4L16 5l2.4-.6L19 2Z" /></>,
  globe: <><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3a14 14 0 0 1 0 18m0-18a14 14 0 0 0 0 18" /></>,
  arrow: <><path d="M7 17 17 7M7 7h10v10" /></>,
  info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v5m0-8h.01" /></>,
  refresh: <><path d="M20 7v5h-5M4 17v-5h5" /><path d="M5.5 9a7 7 0 0 1 12.2-2L20 12M4 12l2.3 5a7 7 0 0 0 12.2-2" /></>,
  file: <><path d="M6 3h8l4 4v14H6z" /><path d="M14 3v5h5M9 13h6m-6 3h6" /></>,
  folder: <><path d="M3.5 7.5h6l2 2h9v9.2a1.8 1.8 0 0 1-1.8 1.8H5.3a1.8 1.8 0 0 1-1.8-1.8V7.5Z" /><path d="M3.5 7.5V5.8A1.8 1.8 0 0 1 5.3 4h4l2.2 2.5" /></>,
  pin: <><path d="m16 4 4 4-3 1 1 4-2 2-4-4-5 5-2-2 5-5-4-4 2-2 4 1 1-3Z" /><path d="m5 19 2-2" /></>,
  archive: <><path d="M4 7h16v13H4zM3 4h18v3H3z" /><path d="M9 11h6" /></>,
  glasses: <><path d="m3 10 1-4 6-.5 2 4 2-4 6 .5 1 4" /><circle cx="7.5" cy="14.5" r="3.5" /><circle cx="16.5" cy="14.5" r="3.5" /><path d="M11 14.5h2" /></>,
  waveform: <><path d="M4 10v4m4-8v12m4-15v18m4-14v10m4-7v4" /></>,
  volume: <><path d="M4 10v4h4l5 4V6l-5 4H4Z" /><path d="M17 9a5 5 0 0 1 0 6m2-9a9 9 0 0 1 0 12" /></>,
  settings: <><path d="M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z" /><path d="m19.4 13.5 1.1.8-1.5 2.6-1.3-.5a7.7 7.7 0 0 1-1.4.8l-.2 1.4h-3l-.3-1.4a7.7 7.7 0 0 1-1.4-.8l-1.3.5-1.5-2.6 1.1-.8a7.7 7.7 0 0 1 0-1.6l-1.1-.8 1.5-2.6 1.3.5a7.7 7.7 0 0 1 1.4-.8l.3-1.4h3l.2 1.4a7.7 7.7 0 0 1 1.4.8l1.3-.5 1.5 2.6-1.1.8a7.7 7.7 0 0 1 0 1.6Z" /></>,
  user: <><circle cx="12" cy="8" r="3.3" /><path d="M5 20a7 7 0 0 1 14 0" /><circle cx="12" cy="12" r="9" /></>,
  keyboard: <><rect x="3" y="6" width="18" height="12" rx="2" /><path d="M7 10h.01M10 10h.01M13 10h.01M16 10h.01M7 13h.01M10 13h.01M13 13h.01M16 13h.01M9 16h6" /></>,
  grid: <><circle cx="6" cy="6" r="2.2" /><circle cx="18" cy="6" r="2.2" /><circle cx="6" cy="18" r="2.2" /><circle cx="18" cy="18" r="2.2" /></>,
  briefcase: <><rect x="3" y="7" width="18" height="13" rx="2" /><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m-13 4h18m-11 0v2h4v-2" /></>,
  zap: <><path d="M13 2 4 14h7l-1 8 10-13h-7l1-7Z" /></>,
  panel: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /></>,
  logout: <><path d="M10 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5M14 16l4-4-4-4m4 4H9" /></>,
}

export function Icon({
  name,
  size = 18,
  ...props
}: SVGProps<SVGSVGElement> & { name: IconName; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      {...props}
    >
      {paths[name]}
    </svg>
  )
}
