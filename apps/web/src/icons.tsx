import type { CSSProperties } from 'react';

type IconName = 'projects' | 'connections' | 'account' | 'activity' | 'tasks' | 'settings' | 'plus' | 'search' | 'arrow' | 'external' | 'check' | 'clock' | 'pause' | 'close' | 'code' | 'file' | 'chevron' | 'logout' | 'shield' | 'terminal' | 'copy' | 'refresh' | 'inbox' | 'sparkle' | 'beaker' | 'branch' | 'eye' | 'loader' | 'sliders';
const paths: Record<IconName, string> = {
  projects: 'M3 7V4h6l2 3h10v13H3V7Z',
  connections: 'm10 13 4-4m-6 7-1 1a4 4 0 0 1-6-6l4-4a4 4 0 0 1 6 0m2 1 1-1a4 4 0 0 1 6 6l-4 4a4 4 0 0 1-6 0',
  account: 'M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 21v-2a8 8 0 0 1 16 0v2',
  activity: 'M3 12h4l3-8 4 16 3-8h4', tasks: 'M9 5h12M9 12h12M9 19h12M3 4l1 1 2-2M3 11l1 1 2-2M3 18l1 1 2-2',
  settings: 'M4 6h16M4 12h16M4 18h16M8 3v6M16 9v6M10 15v6', plus: 'M12 5v14M5 12h14', search: 'M21 21l-5-5M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0',
  arrow: 'M5 12h14M13 6l6 6-6 6', external: 'M14 3h7v7M10 14 21 3M10 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5',
  check: 'M5 12l4 4L19 6', clock: 'M12 8v5l3 2M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0', pause: 'M8 5v14M16 5v14',
  close: 'M6 6l12 12M6 18 18 6', code: 'm8 6-6 6 6 6m8-12 6 6-6 6m-3-15-2 18', file: 'M14 2H5v20h14V7l-5-5v5h5M8 12h8M8 16h8',
  chevron: 'm9 5 7 7-7 7', logout: 'M9 4H4v16h5M10 12h11m-5-5 5 5-5 5', shield: 'm12 2 9 4v6c0 5-9 10-9 10S3 17 3 12V6l9-4m-5 10 3 3 6-6',
  terminal: 'm5 7 5 5-5 5m8 0h6', copy: 'M9 9h12v12H9zM5 15H3V3h12v2', refresh: 'M20 7V2m0 5h-5M4 17v5m0-5h5M4 9a8 8 0 0 1 14-5l2 3M4 17l2 3a8 8 0 0 0 14-5',
  inbox: 'M3 13h5l2 3h4l2-3h5M5 4h14l2 9v7H3v-7l2-9Z', sparkle: 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3ZM19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15Z',
  beaker: 'M9 3h6M10 3v6l-5 9a2 2 0 0 0 2 3h10a2 2 0 0 0 2-3l-5-9V3M7 15h10', branch: 'M6 3v12M6 15a3 3 0 1 0 3 3M18 9a3 3 0 1 0-3-3M18 9a9 9 0 0 1-9 9',
  eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7ZM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z', loader: 'M12 2v4M12 18v4M4.9 4.9l2.8 2.8M16.3 16.3l2.8 2.8M2 12h4M18 12h4M4.9 19.1l2.8-2.8M16.3 7.7l2.8-2.8',
  sliders: 'M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6',
};
export function Icon({ name, size = 18, style }: { name: IconName; size?: number; style?: CSSProperties }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={style}><path d={paths[name]} /></svg>;
}
export function Mark() { return <svg width="27" height="27" viewBox="0 0 28 28" fill="none" aria-hidden="true"><path d="m6 21 8-16 8 16M10 17h8" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"/><path d="M14 22v3" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"/></svg>; }
