const shapes = {
  overview: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  user: 'M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M4 21a8 8 0 0 1 16 0',
  rooms:
    'M20 4a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H9l-6 4v-5a2 2 0 0 1-1-2V6a2 2 0 0 1 2-2z M7 10h.01 M12 10h.01 M17 10h.01',
  document: 'M5 2h9l5 5v15H5z M14 2v6h5 M8 12h8 M8 16h8',
  globe:
    'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M16 12a4 10 0 1 1-8 0 4 10 0 1 1 8 0 M3 8h18 M3 16h18',
  shield:
    'M12 2c3 2 6 3 9 4v5c0 6-4 9-9 11-5-2-9-5-9-11V6c3-1 6-2 9-4z M14 10a2 2 0 1 1-4 0 2 2 0 1 1 4 0 M12 12v4',
  backup:
    'M4 7v5h5 M20 17v-5h-5 M5.5 12a7 7 0 0 1 12-4.5L20 10 M4 14l2.5 2.5A7 7 0 0 0 18.5 12 M9 3h6v4H9z M9 17h6v4H9z',
  settings:
    'M10 2h4l1 3 2 1 3-1 2 3-2 3v2l2 3-2 3-3-1-2 1-1 3h-4l-1-3-2-1-3 1-2-3 2-3v-2L2 8l2-3 3 1 2-1z M15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0',
  server:
    'M2 3h20v18H2z M2 12h20 M5 7.5h.01 M8 7.5h.01 M5 16.5h.01 M8 16.5h.01',
  live:
    'M13 12a1 1 0 1 1-2 0 1 1 0 1 1 2 0 M7 7a7 7 0 0 0 0 10 M17 7a7 7 0 0 1 0 10 M4 4a11 11 0 0 0 0 16 M20 4a11 11 0 0 1 0 16',
  chevronDown: 'm6 9 6 6 6-6',
  chevronRight: 'm9 6 6 6-6 6',
  close: 'm6 6 12 12 M18 6 6 18',
  plus: 'M12 5v14 M5 12h14',
  search: 'M16 10a6 6 0 1 1-12 0 6 6 0 1 1 12 0 M14.5 14.5 21 21',
  more: 'M5 12h.01 M12 12h.01 M19 12h.01',
  flag: 'M4 22V3c6-5 10 5 16 0v12c-6 5-10-5-16 0',
  warning:
    'M11.2 3.6a.9.9 0 0 1 1.6 0l9 15.6a1 1 0 0 1-.9 1.5H3.1a1 1 0 0 1-.9-1.5z M12 9v4.5 M12 17h.01',
  lock: 'M4 10h16v12H4z M7 10V7a5 5 0 1 1 10 0v3 M12 15v2',
  reload:
    'M21 3v6h-6 M3 21v-6h6 M20.5 8.5a9 9 0 0 0-16.75-1 M3.5 15.5a9 9 0 0 0 16.75 1',
  info: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M12 11v6 M12 7h.01',
  laptop: 'M4 4h16v12H4z M4 16l-2 4h20l-2-4 M10 18h4',
  phone:
    'M8 2h8a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z M10 5h4 M11 19h2',
};

export type IconName = keyof typeof shapes;

export function Icon(props: { name: IconName; class?: string }) {
  return (
    <svg
      class={['icon', props.class]}
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      stroke-width='1.6'
      stroke-linecap='round'
      stroke-linejoin='round'
      aria-hidden='true'
    >
      <path d={shapes[props.name]} />
    </svg>
  );
}
